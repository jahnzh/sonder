// Add to library's searches for a book added on its own (#965, spec #964 part A): what an add queues, the one queue it
// shares with the series searches, the automatic pick and its holds, a download that is joined, Remove from library,
// Retry, and what the Book page and Activity read of it. The catalogue is the recorded AudiobookDB and Open Library
// answers (tests/audiobookdb-fixture.ts); every source is a fake below and no request leaves the process.
// AudioBookBay's answers go through the real listing parser, so a release reaches the rule as the source gives it.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-work-search-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
process.env.AUDIOBOOKDB_API_KEY = "env-key";

const { createControl, fixtureFetch, fixtureBook, fixtureRelease, seriesMember } = await import("./audiobookdb-fixture.ts");
const control = createControl();
// Books of the catalogue with what a pick's evidence reads: a release's narrator and its length.
const catalogueBook = (id: string, title: string, author: string, narrator: string, lengthMs: number, language = "English") => {
  control.books.set(`bk-${id}`, fixtureBook(`bk-${id}`, title, author, { releases: [{ id: `rl-${id}` }] }));
  control.releases.set(`rl-${id}`, fixtureRelease(`rl-${id}`, `bk-${id}`, narrator, lengthMs, language, null, 10));
  return `work-abdb-bk-${id}`;
};
const SAPIENS = catalogueBook("sapiens", "Sapiens: A Brief History of Humankind", "Yuval Noah Harari", "Derek Perkins", 54_780_000);
const HAIL_MARY = catalogueBook("hail-mary", "Project Hail Mary", "Andy Weir", "Ray Porter", 58_200_000);
/**
 * Book details in the shape production answers them (as the review of #965 recorded it): no date of the book's own,
 * and each of `releases` with its `releaseDate`. One whose releases all lie in the future, one with a release out.
 */
const recordedBook = (id: string, title: string, dates: string[]) => {
  control.books.set(`bk-${id}`, {
    id: `bk-${id}`,
    title,
    subtitle: null,
    people: [{ name: "Ada Author", role: { name: "Author" } }],
    image: { url: `https://cdn.audiobookdb.org/${id}` },
    releases: dates.map((releaseDate, index) => ({ id: `rl-${id}-${index}`, releaseDate, language: { code: "en", name: "English" } })),
  });
  dates.forEach((_, index) => control.releases.set(`rl-${id}-${index}`, fixtureRelease(`rl-${id}-${index}`, `bk-${id}`, "Nora Reader", 30_000_000, "English", null, 5)));
  return `work-abdb-bk-${id}`;
};
const RECORDED_LATER = recordedBook("recorded-later", "Recorded later", ["2999-03-01", "2999-09-01"]);
const RECORDED_OUT = recordedBook("recorded-out", "Recorded out", ["2019-03-01", "2999-09-01"]);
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
type SeriesAudioSearchDeps = import("../server/series-audio.ts").SeriesAudioSearchDeps;
type SeriesMamResult = import("../server/series-audio.ts").SeriesMamResult;
const { classifySeriesAudioKind } = await import("../server/series-audio.ts");
const { parseAbbListings } = await import("../server/services.ts");
type SeriesAcquisitionDeps = import("../server/series-acquisition.ts").SeriesAcquisitionDeps;
const { setPaused } = await import("../server/activity-pause.ts");
const { magnetHash } = await import("../server/acquisitions.ts");
const { getWorkMediaState } = await import("../server/work-media-state.ts");
const { searchQueuePlaces } = await import("../server/search-queue.ts");
const { isPlainReading, queueWorkSearch, releaseIsBook, workSearchQueries } = await import("../server/work-search.ts");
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
const LEVIATHAN = "work-abdb-bk-leviathan";
const SCHWARM = "work-abdb-bk-german";

/** A listing of AudioBookBay: its heading as the site writes it ("Title - Author"), and what its post names. */
type Release = { id: string; title: string; narrator?: string | null; language?: string | null };
/** AudioBookBay's listing, MyAnonamouse's rows (asked only when a test has some) and Prowlarr's results; a release's magnet is made of its id. */
let releases: Release[] = [];
let mamRows: SeriesMamResult[] = [];
let prowlarrRows: { id: string; title: string; infoHash?: string | null }[] = [];
let audioDeps: SeriesAudioSearchDeps;
const abbPost = (release: Release) =>
  `<div class="post"><div class="postTitle"><h2><a href="/abss/${release.id}/">${release.title}</a></h2></div>` +
  `<div class="postInfo">Category: Fiction ${release.language ? `Language: ${release.language} ` : ""}Keywords: x</div>` +
  `<div class="postContent">Posted: 1 Jan 2024 ${release.narrator ? `Narrated by: ${release.narrator} ` : ""}Format: M4B / Bitrate: 64 Kbps File Size: 400 MBs</div></div>`;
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
  mamRows = [];
  prowlarrRows = [];
  cached = new Set();
  hold = null;
  searched.length = 0;
  acquired = [];
  ebookSearch = async () => ({ downloaded: [{ id: "libgen-deadbeef", status: "held" as const }], skipped: null, failures: [] });
  setPaused("series-acquisition", false);
  resetSeriesAcquisitionDeps();
  for (const table of ["work_search_jobs", "acquisition_works", "acquisition_packs", "series_acquisition_jobs", "user_series_seen_works", "user_saved_series_works", "user_saved_series",
    "series_catalogue_works", "series_catalogue", "work_media_states", "user_acquisitions", "acquisitions", "user_want_to_read", "user_hidden_library", "user_library"])
    sqlite.exec(`DELETE FROM ${table}`);
  audioDeps = {
    abbSearch: async (query: string, page?: number) => {
      searched.push(`audio:${query}`);
      if (hold) {
        hold.askedNow();
        await hold.opened;
      }
      return { results: (page ?? 1) === 1 ? parseAbbListings(releases.map(abbPost).join(""), "https://audiobookbay.test") : [], page: page ?? 1, nextPage: null };
    },
    prowlarrSearch: async () => ({ results: prowlarrRows, page: 1, nextPage: null }),
    abbMagnetLink: async (id: string) => magnetOf(id),
    prowlarrMagnetLink: async (id: string) => magnetOf(id),
    cachedHashes: async () => cached,
    log: () => {},
  };
  setSeriesAcquisitionDeps({
    acquire: fakeAcquire,
    seriesAudioDeps: audioDeps,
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
      `SELECT id, user_id AS userId, work_id AS workId, kind, status, error, queued_at AS queuedAt, retry_at AS retryAt FROM work_search_jobs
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
const resume = () => setPaused("series-acquisition", false);
/** What the sources were asked for, of one kind. */
const asked = (kind: "audio" | "ebook") => searched.filter((entry) => entry.startsWith(`${kind}:`)).map((entry) => entry.slice(kind.length + 1));
/** An English listing read by someone the catalogue does not name: no evidence of an edition unless the test gives it. */
const english = (id: string, title: string, extra: Partial<Release> = {}): Release => ({ id, title, narrator: "A Reader", language: "English", ...extra });
/** A row of MyAnonamouse: its link is `mam:<number>`. */
const mamRow = (number: number, title: string, authors: string[], extra: Partial<SeriesMamResult> = {}): SeriesMamResult => ({
  id: `mam-${number}`, title, authors, series: [], narrator: "A Reader", language: "English", lengthMs: null, ...extra,
});
const useMam = (rows: SeriesMamResult[]) => {
  mamRows = rows;
  audioDeps.mamSearch = async () => ({ results: mamRows });
};
/** A work the catalogue does not know, as a file of the user's own leaves one. */
const ownWork = (id: string, title: string, author: string) => {
  sqlite.prepare("INSERT OR IGNORE INTO works(id,title,author,description,genre,year) VALUES(?,?,?,'','Fiction',2001)").run(id, title, author);
  return id;
};
type Sources = { abb?: Release[]; mam?: SeriesMamResult[]; prowlarr?: { id: string; title: string; infoHash?: string | null }[] };
/**
 * One audiobook search of the work through the queue, with these answers of the sources: the link it downloaded, or
 * null when it downloaded nothing and left the work held "Not added" (`empty_search`).
 */
async function pickOf(workId: string, sources: Sources): Promise<string | null> {
  if (!(await workOf(admin, workId).catch(() => null))?.inLibrary) {
    pause();
    await add(admin, workId);
    resume();
  }
  for (const table of ["work_search_jobs", "work_media_states", "user_acquisitions", "acquisitions"]) sqlite.exec(`DELETE FROM ${table}`);
  acquired = [];
  releases = sources.abb ?? [];
  prowlarrRows = sources.prowlarr ?? [];
  if (sources.mam) useMam(sources.mam);
  else delete audioDeps.mamSearch;
  queueWorkSearch(ADMIN_ID, workId, "audio");
  await tickSeriesAcquisition();
  assert.deepEqual(jobs(workId).map((job) => [job.kind, job.status, job.error]), [["audio", "done", null]]);
  if (acquired.length) return acquired[0].magnet;
  assert.equal(getWorkMediaState(ADMIN_ID, workId)?.holdReason, "empty_search", "no pick holds the work");
  return null;
}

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
  resume();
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
  resume();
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

test("a book detail as production answers it: the dates are its releases', and no date of the book's own", async () => {
  // Every release lies in the future: held, and no source asked.
  releases = [english("later-en", "Recorded later - Ada Author")];
  await add(admin, RECORDED_LATER);
  await tickSeriesAcquisition();
  assert.equal(getWorkMediaState(ADMIN_ID, RECORDED_LATER)?.holdReason, "unreleased");
  assert.deepEqual([asked("audio"), acquired], [[], []]);
  // One release is out: the book is searched for and its pick downloaded.
  releases = [english("out-en", "Recorded out - Ada Author")];
  await add(admin, RECORDED_OUT);
  await tickSeriesAcquisition();
  assert.deepEqual(asked("audio"), ["Recorded out", "Recorded out Author"]);
  assert.deepEqual(acquired.map((entry) => entry.magnet), [magnetOf("out-en")]);
});

test("a work with playable audio queues no audiobook search, one with an ebook the reader opens no ebook search", async () => {
  pause();
  const heard = ownWork("w-heard", "Heard already", "Ada Author");
  db.insert(schema.editions).values({ id: "ed-heard", workId: heard, cover: "", narrator: "N", rating: 0, sourceLabel: "Local" }).onConflictDoNothing().run();
  db.insert(schema.recordings).values({ id: "rec-heard", editionId: "ed-heard" }).onConflictDoNothing().run();
  db.insert(schema.tracks)
    .values({ id: "track-heard", recordingId: "rec-heard", title: "Ch", index: 0, duration: 10, chapters: [], source: join(temp, "heard.mp3"), sourceType: "local" })
    .onConflictDoNothing()
    .run();
  await add(admin, heard);
  assert.deepEqual(jobs(heard).map((job) => job.kind), ["ebook"]);

  const read = ownWork("w-read", "Read already", "Ada Author");
  const epub = join(temp, "read.epub");
  writeFileSync(epub, "epub");
  sqlite.prepare("INSERT OR IGNORE INTO ebook_editions(id,work_id,format,source) VALUES('eb-read',?,'epub',?)").run(read, epub);
  await add(admin, read);
  assert.deepEqual(jobs(read).map((job) => job.kind), ["audio"]);
});

test("Get on a book outside the library adds it with the file being got: that kind queues no search", async () => {
  pause();
  const got = async (workId: string, body: unknown) => {
    const answer = await call(admin, "PUT", `/api/works/${workId}/library`, body);
    assert.deepEqual(answer.json(), { ok: true, workId }, answer.body);
    return jobs(workId).map((job) => job.kind);
  };
  assert.deepEqual(await got(EXCESSION, { getting: "audio" }), ["ebook"]);
  assert.deepEqual(await got(SAPIENS, { getting: "ebook" }), ["audio"]);
  // An older build's body (none, or an empty one) and a value this server does not know queue both, as before.
  assert.deepEqual(await got(HAIL_MARY, {}), ["audio", "ebook"]);
  assert.deepEqual(await got(LEVIATHAN, { getting: "everything" }), ["audio", "ebook"]);
});

test("a sure pick is downloaded for the account that added the book", async () => {
  // Another author's book of the same title, a French release, another book of the title's words, a set, and the
  // book's own release in English. None is read by the catalogue's narrator: the title and the author decide.
  releases = [
    english("exc-other-author", "Excession - Mary Other"),
    english("exc-fr", "Excession (version française) - Iain M. Banks", { language: "French", narrator: "Lecteur" }),
    english("exc-other", "Excession of Grace - Mary Other"),
    english("exc-set", "The Culture Books 1-10 Excession - Iain M. Banks"),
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
    english("exc-fr", "Excession - Iain M. Banks", { language: "French", narrator: "Lecteur" }),
    // No language named, and neither the catalogue's narrator nor its length.
    english("exc-unnamed", "Excession - Iain M. Banks", { language: null, narrator: "Someone Else" }),
  ];
  await add(admin, EXCESSION);
  await tickSeriesAcquisition();
  assert.deepEqual(acquired, []);
  assert.equal(getWorkMediaState(ADMIN_ID, EXCESSION)?.holdReason, "empty_search");
  assert.deepEqual(jobs(EXCESSION).map((job) => [job.kind, job.status]), [["audio", "done"], ["ebook", "done"]]);
});

test("a release that names no language is picked with the catalogue's narrator as evidence", async () => {
  releases = [english("exc-kenny", "Excession - Iain M. Banks", { language: null, narrator: "Peter Kenny" })];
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
  releases = [english("exc-en", "Excession - Iain M. Banks")];
  resume();
  await tickSeriesAcquisition();
  // Its own link through the acquisition path: that download again for this account, and no source asked.
  assert.deepEqual(acquired, [{ magnet: running, workId: EXCESSION, userId: ADMIN_ID }]);
  assert.deepEqual(asked("audio"), []);
  assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 1);
  assert.equal((await workOf(admin, EXCESSION)).mediaState?.state, "queued");
});

test("a download the user starts while the sources are asked is joined in place of the pick", async () => {
  releases = [english("exc-en", "Excession - Iain M. Banks")];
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

  // The older route, by edition (a build from before the library by work): the same, with the work's last row.
  await add(admin, EXCESSION);
  assert.equal(jobs().length, 2);
  const edition = sqlite.prepare("SELECT u.book_id FROM user_library u JOIN audio_editions e ON e.id=u.book_id WHERE u.user_id=? AND e.work_id=?").pluck().get(ADMIN_ID, EXCESSION) as string;
  assert.equal((await call(admin, "DELETE", `/api/library/${encodeURIComponent(edition)}`)).statusCode, 200);
  assert.deepEqual(jobs(), []);

  // A book that left the library by a route that drops nothing is searched for no more when its turn comes.
  await add(admin, EXCESSION);
  sqlite.prepare("DELETE FROM user_library WHERE user_id=? AND book_id=?").run(ADMIN_ID, edition);
  assert.equal(jobs().length, 2);
  resume();
  await tickSeriesAcquisition();
  assert.deepEqual([asked("audio"), asked("ebook"), jobs()], [[], [], []]);

  // Added again, its searches wait again; removed while the sources are asked, its pick is not downloaded.
  releases = [english("exc-en", "Excession - Iain M. Banks")];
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
  resume();
  await tickSeriesAcquisition();
  const [job] = jobs();
  assert.equal(job.status, "pending");
  assert.ok(job.retryAt && job.retryAt > Date.now());
  assert.deepEqual((await workOf(admin, BRIDGE)).searches?.ebook, {
    status: "pending", place: null, retrying: true, retryAt: job.retryAt, reason: "Library Genesis could not be reached. Try another mirror.",
  });
});

test("the series' searches and those of books added on their own wait in one queue, in one order; Activity lists both, a book's own by its book", async () => {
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

  // Activity (the administrator's view): each search with its place, a book's own search named by its book and opening it.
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

  // Activity's Retry reaches a book's own failed search by its id; one that has not failed is refused.
  sqlite.prepare("UPDATE work_search_jobs SET status='failed', error='No answer' WHERE id=?").run(bridge.id);
  pause();
  const retried = await call(admin, "POST", "/api/activity/items/retry", { id: `series-acquisition:${bridge.id}` });
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(jobs(BRIDGE)[0].status, "pending");
  assert.equal((await call(admin, "POST", "/api/activity/items/retry", { id: `series-acquisition:${bridge.id}` })).statusCode, 409);
});

test("Pause is read before every job: the search that runs finishes, the ones behind it wait until the queue is on again", async () => {
  // Three searches; the queue is switched off while the first one asks its sources.
  const held = holdSearch();
  await add(admin, EXCESSION);
  await add(admin, BRIDGE);
  await held.asked;
  assert.deepEqual(jobs().map((job) => [job.workId, job.kind, job.status]), [[EXCESSION, "audio", "searching"], [EXCESSION, "ebook", "pending"], [BRIDGE, "ebook", "pending"]]);
  pause();
  hold = null;
  held.open();
  await tickSeriesAcquisition();
  assert.deepEqual(jobs().map((job) => job.status), ["done", "pending", "pending"]);
  assert.deepEqual(asked("ebook"), []);

  // Whoever starts a run: a series saved, an add and a Retry start none while the queue is off.
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await add(admin, WASP);
  sqlite.prepare("UPDATE work_search_jobs SET status='failed', error='No answer' WHERE work_id=?").run(BRIDGE);
  assert.equal((await call(admin, "POST", `/api/works/${BRIDGE}/searches/ebook/retry`)).statusCode, 200);
  await tickSeriesAcquisition();
  assert.deepEqual(asked("ebook"), []);
  assert.deepEqual(sqlite.prepare("SELECT status FROM series_acquisition_jobs").pluck().all(), ["pending"]);
  assert.ok(jobs().every((job) => job.status === "pending" || (job.workId === EXCESSION && job.kind === "audio")));

  // On again, they run.
  searched.length = 0;
  resume();
  await tickSeriesAcquisition();
  assert.deepEqual(asked("ebook").sort(), ["Excession", "The Bridge", "The Wasp Factory"]);
  assert.ok(asked("audio").some((query) => /Saga/.test(query)));
  assert.deepEqual([...new Set(jobs().map((job) => job.status))], ["done"]);
  assert.deepEqual(sqlite.prepare("SELECT status FROM series_acquisition_jobs").pluck().all(), ["done"]);
});

test("a search of a saved series takes the book's file over from the book's own search, where it searches for the file", async () => {
  pause();
  await add(admin, "work-abdb-bk-saga-1");
  assert.deepEqual(jobs().map((job) => job.kind), ["audio", "ebook"]);
  // Saving the series starts the queue: its audiobook search is caught running.
  resume();
  const held = holdSearch();
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await held.asked;
  // The audiobook is the series search's now; the ebook, which the series does not search for, stays the book's own.
  assert.deepEqual(jobs().map((job) => job.kind), ["ebook"]);
  assert.deepEqual(sqlite.prepare("SELECT work_id, kind, status FROM series_acquisition_jobs").all(), [{ work_id: "work-abdb-bk-saga-1", kind: "audio", status: "searching" }]);
  // Removed and added again while the series search runs: the audiobook is left to that search.
  assert.equal((await call(admin, "DELETE", "/api/works/work-abdb-bk-saga-1/library")).statusCode, 200);
  assert.deepEqual(jobs(), []);
  await add(admin, "work-abdb-bk-saga-1");
  assert.deepEqual(jobs().map((job) => job.kind), ["ebook"]);
});

test("a series job that queues no search leaves the book's own search in the queue", async () => {
  pause();
  // A book that is not out yet: the series' audiobook job is done at once (held), its ebook job waits.
  await add(admin, LATER);
  assert.deepEqual(jobs(LATER).map((job) => [job.kind, job.status]), [["audio", "pending"], ["ebook", "pending"]]);
  const saved = await call(admin, "POST", "/api/series", { id: "sr-later", bookIds: ["bk-later"], searchAudio: true, searchEbooks: true });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(sqlite.prepare("SELECT kind, status FROM series_acquisition_jobs ORDER BY kind").all(), [{ kind: "audio", status: "done" }, { kind: "ebook", status: "pending" }]);
  assert.deepEqual(jobs(LATER).map((job) => [job.kind, job.status]), [["audio", "pending"]]);
});

test("a series search for a book whose download is on its way starts no second one", async () => {
  releases = [english("saga-en", "Saga opening - Ada Author", { narrator: "Jefferson Mays" })];
  await add(admin, "work-abdb-bk-saga-1");
  await tickSeriesAcquisition();
  assert.deepEqual(acquired.map((entry) => entry.magnet), [magnetOf("saga-en")]);
  // Another release would be the series search's pick now.
  releases = [english("saga-other", "Saga opening - Ada Author", { narrator: "Jefferson Mays" })];
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await tickSeriesAcquisition();
  assert.deepEqual(sqlite.prepare("SELECT kind, status FROM series_acquisition_jobs").all(), [{ kind: "audio", status: "done" }]);
  assert.deepEqual(acquired.map((entry) => entry.magnet), [magnetOf("saga-en")]);
  assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 1);
});

test("when a release is the book's: surely, only with evidence of its edition, or not", () => {
  const dune = { title: "Dune", author: "Frank Herbert", position: null };
  // A source that names authors: one of them is the book's by the whole name, in any order of its words.
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Frank Herbert"] }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)", authors: ["Herbert, Frank"] }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Someone Else"] }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Brian Herbert"] }), false, "a last name alone is no one's");
  assert.equal(releaseIsBook({ ...dune, author: "Iain M. Banks", title: "Excession" }, { title: "Excession", authors: ["Russell Banks"] }), false);
  // Initials are one name however they are written.
  const fellowship = { title: "The Lord of the Rings: The Fellowship of the Ring", author: "J.R.R. Tolkien", position: null };
  assert.equal(releaseIsBook(fellowship, { title: "The Lord of the Rings: The Fellowship of the Ring", authors: ["J. R. R. Tolkien"] }), true);
  assert.equal(releaseIsBook({ title: "Leviathan Wakes", author: "James S. A. Corey", position: 1 }, { title: "Leviathan Wakes", authors: ["James S A Corey"] }), true);

  // A source that names none: the author written into the title, else the author is in doubt.
  assert.equal(releaseIsBook(dune, { title: "Dune - Frank Herbert" }), true);
  assert.equal(releaseIsBook(dune, { title: "Frank Herbert - Dune" }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune by Frank Herbert (Unabridged)" }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune" }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)" }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune - Some Other" }), false, "more than the title, and not the author's name");
  assert.equal(releaseIsBook(dune, { title: "Dune - Brian Herbert" }), false, "another person of the last name");
  assert.equal(releaseIsBook(dune, { title: "Dune: House Atreides - Brian Herbert" }), false);
  // A work with no author is the book's only with evidence, whatever the release names.
  for (const author of ["Unknown author", ""]) {
    const beowulf = { title: "Beowulf", author, position: null };
    assert.equal(releaseIsBook(beowulf, { title: "Beowulf" }), "evidence");
    assert.equal(releaseIsBook(beowulf, { title: "Beowulf", authors: ["Seamus Heaney"] }), "evidence");
    assert.equal(releaseIsBook(beowulf, { title: "Beowulf: A New Translation" }), false);
  }

  // The title: both whole titles agree. A subtitle only one of them has leaves it in doubt; two subtitles are two books.
  const sapiens = { title: "Sapiens: A Brief History of Humankind", author: "Yuval Noah Harari", position: null };
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens: A Brief History of Humankind", authors: ["Yuval Noah Harari"] }), true);
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens", authors: ["Yuval Noah Harari"] }), "evidence");
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens: A Graphic History", authors: ["Yuval Noah Harari"] }), false);
  assert.equal(releaseIsBook({ title: "Project Hail Mary", author: "Andy Weir", position: null }, { title: "Project Hail Mary: A Novel", authors: ["Andy Weir"] }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune: House Atreides", authors: ["Frank Herbert"] }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune: House Atreides" }), false, "the title and the author in doubt");
  const zahn = ["Timothy Zahn"];
  assert.equal(releaseIsBook({ title: "Star Wars: Heir to the Empire", author: zahn[0], position: null }, { title: "Star Wars: Dark Force Rising", authors: zahn }), false);
  assert.equal(releaseIsBook({ title: "Star Wars: Thrawn", author: zahn[0], position: null }, { title: "Star Wars: Heir to the Empire", authors: zahn }), false);
  assert.equal(releaseIsBook({ title: "Mistborn: The Final Empire", author: "Brandon Sanderson", position: 1 }, { title: "Mistborn: The Well of Ascension", authors: ["Brandon Sanderson"] }), false);
  assert.equal(releaseIsBook(fellowship, { title: "The Lord of the Rings: The Two Towers", authors: ["J. R. R. Tolkien"] }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune Messiah", authors: ["Frank Herbert"] }), false, "another title");
  assert.equal(releaseIsBook({ title: "It", author: "Stephen King", position: null }, { title: "It Ends with Us", authors: ["Colleen Hoover"] }), false);

  // A place in a series: a release at another place is another book.
  const second = { title: "Caliban's War", author: "James S. A. Corey", position: 2 };
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 2: Caliban's War", authors: ["James S. A. Corey"] }), true);
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 3: Caliban's War", authors: ["James S. A. Corey"] }), false);
  assert.equal(releaseIsBook(second, { title: "Caliban's War (The Expanse #2)" }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune - Book 2 - Dune Messiah", authors: ["Frank Herbert"] }), false, "another book of the series");
  assert.equal(releaseIsBook(dune, { title: "Dune (Dune Chronicles, Book 1)", authors: ["Frank Herbert"] }), true);
});

test("a release that is not a plain reading of the book is never the book's, unless the mark is in the book's own title", () => {
  const dune = { title: "Dune", author: "Frank Herbert", position: null };
  const herbert = ["Frank Herbert"];
  for (const title of [
    "Dune (Abridged)", "Dune [BBC Radio Dramatisation]", "Dune (Dramatized)", "Dune: The Dramatization", "Dune (Radio Play)", "Dune - An Audio Drama",
    "Dune: A Study Guide", "Dune (Summary)", "Dune: Analysis", "Dune Workbook", "Dune: A Companion", "Dune (Sample)", "Dune (Excerpt)", "Dune: The Graphic Novel",
  ])
    assert.equal(releaseIsBook(dune, { title, authors: herbert }), false, title);
  assert.equal(releaseIsBook(dune, { title: "Dune: A Study Guide", authors: ["Frank Herbert", "SparkNotes"] }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)", authors: herbert }), true, "unabridged is no mark");
  assert.equal(releaseIsBook(dune, { title: "Dune (Un-abridged)", authors: herbert }), true);
  // The book's own word is no mark.
  assert.equal(releaseIsBook({ title: "The Companion", author: "Katie Alender", position: null }, { title: "The Companion", authors: ["Katie Alender"] }), true);
  assert.equal(isPlainReading("A Summary of Everything", "A Summary of Everything (Abridged)"), false);
  // A set and an acted release pass the title rule; the pick's own rule leaves them out (the queue test below).
  assert.equal(releaseIsBook(dune, { title: "Dune (Books 1-6)", authors: herbert }), true);
  assert.equal(releaseIsBook(dune, { title: "Dune (Full Cast)", authors: herbert }), true);
  assert.deepEqual(["Dune (Books 1-6)", "Dune (Full Cast)", "Dune (BBC Radio Dramatisation)", "Dune: The Dramatization"].map(classifySeriesAudioKind), ["compilation", "episodic", "episodic", "episodic"]);
});

test("a release of another book, or one that is no plain reading, is never downloaded", async () => {
  const dune = ownWork("w-dune", "Dune", "Frank Herbert");
  const cases: [string, string, Sources][] = [
    [ownWork("w-heir", "Star Wars: Heir to the Empire", "Timothy Zahn"), "the next book under the same head", { mam: [mamRow(1, "Star Wars: Dark Force Rising", ["Timothy Zahn"])], abb: [english("dark-force", "Star Wars: Dark Force Rising - Timothy Zahn")] }],
    [ownWork("w-thrawn", "Star Wars: Thrawn", "Timothy Zahn"), "another book of the author under the same head", { mam: [mamRow(2, "Star Wars: Heir to the Empire", ["Timothy Zahn"])] }],
    [ownWork("w-mistborn", "Mistborn: The Final Empire", "Brandon Sanderson"), "book 2 of the series", { mam: [mamRow(3, "Mistborn: The Well of Ascension", ["Brandon Sanderson"])], abb: [english("well", "Mistborn: The Well of Ascension - Brandon Sanderson")] }],
    [ownWork("w-fellowship", "The Lord of the Rings: The Fellowship of the Ring", "J.R.R. Tolkien"), "another volume", { mam: [mamRow(4, "The Lord of the Rings: The Two Towers", ["J. R. R. Tolkien"])] }],
    [ownWork("w-sapiens-own", "Sapiens: A Brief History of Humankind", "Yuval Noah Harari"), "another book of the main title", { abb: [english("graphic", "Sapiens: A Graphic History - Yuval Noah Harari")] }],
    [dune, "a prequel by another Herbert, on MyAnonamouse", { mam: [mamRow(5, "Dune: House Atreides", ["Brian Herbert", "Kevin J. Anderson"])] }],
    [dune, "the prequel, on AudioBookBay", { abb: [english("atreides", "Dune: House Atreides - Brian Herbert")] }],
    [dune, "the prequel, in a title that names no author apart", { prowlarr: [{ id: "atreides-p", title: "Dune: House Atreides - Brian Herbert [ENG]", infoHash: "c".repeat(40) }] }],
    [dune, "the title by another Herbert", { mam: [mamRow(6, "Dune", ["Brian Herbert"])], abb: [english("brian", "Dune - Brian Herbert")] }],
    [dune, "a study guide that credits the author", { mam: [mamRow(7, "Dune: A Study Guide", ["Frank Herbert", "SparkNotes"])] }],
    [dune, "abridged", { abb: [english("abridged", "Dune (Abridged) - Frank Herbert")] }],
    [dune, "a radio dramatisation", { abb: [english("bbc", "Dune (BBC Radio Dramatisation) - Frank Herbert")] }],
    [dune, "dramatized", { abb: [english("dramatized", "Dune (Dramatized) - Frank Herbert")] }],
    [dune, "a set under the book's title", { abb: [english("collection", "Dune Collection - Frank Herbert"), english("saga", "Dune (Books 1-6) - Frank Herbert")] }],
    [dune, "an acted release under the book's title", { abb: [english("cast", "Dune (Full Cast) - Frank Herbert")] }],
    [dune, "a summary", { abb: [english("summary", "Summary of Dune - Frank Herbert")] }],
    [dune, "another book of the series", { abb: [english("messiah", "Dune Messiah - Frank Herbert")] }],
    [dune, "the book in French", { abb: [english("french", "Dune - Frank Herbert", { language: "French" })] }],
    [ownWork("w-excession-own", "Excession", "Iain M. Banks"), "another Banks", { mam: [mamRow(8, "Excession", ["Russell Banks"])] }],
    [ownWork("w-legacy", "Legacy", "James Kerr"), "another author's book of the title", { abb: [english("legacy-nora-roberts", "Legacy - Nora Roberts")] }],
    [ownWork("w-it", "It", "Stephen King"), "a title that contains the book's", { abb: [english("ends", "It Ends with Us - Colleen Hoover")], mam: [mamRow(9, "It", ["Alexa Chung"])] }],
    [ownWork("w-beowulf", "Beowulf", "Unknown author"), "a work with no author", { abb: [english("beowulf", "Beowulf")], mam: [mamRow(10, "Beowulf", ["Seamus Heaney"])] }],
    [ownWork("w-beowulf-empty", "Beowulf", ""), "a work with an empty author", { abb: [english("beowulf", "Beowulf")], mam: [mamRow(10, "Beowulf", ["Seamus Heaney"])] }],
  ];
  for (const [workId, label, sources] of cases) assert.equal(await pickOf(workId, sources), null, label);
});

test("the book's own release is downloaded: the whole title with the author's whole name, on MyAnonamouse and on AudioBookBay", async () => {
  const legacy = ownWork("w-legacy", "Legacy", "James Kerr");
  assert.equal(await pickOf(legacy, { mam: [mamRow(21, "Legacy", ["Nora Roberts"]), mamRow(22, "Legacy", ["James Kerr"])] }), "mam:22");
  assert.equal(await pickOf(legacy, { abb: [english("legacy-nora-roberts", "Legacy - Nora Roberts"), english("legacy-james-kerr", "Legacy - James Kerr")] }), magnetOf("legacy-james-kerr"));
  // Initials written another way are the same name.
  assert.equal(await pickOf(ownWork("w-fellowship", "The Lord of the Rings: The Fellowship of the Ring", "J.R.R. Tolkien"), { mam: [mamRow(23, "The Lord of the Rings: The Fellowship of the Ring", ["J. R. R. Tolkien"])] }), "mam:23");
});

test("a title in doubt is downloaded only with evidence of the book's edition: its length, its narrator", async () => {
  // "Sapiens" for "Sapiens: A Brief History of Humankind": as long as the catalogue's release, or not.
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(31, "Sapiens", ["Yuval Noah Harari"], { lengthMs: 54_800_000 })] }), "mam:31");
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(32, "Sapiens", ["Yuval Noah Harari"], { lengthMs: 20_000_000 })] }), null);
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(33, "Sapiens", ["Yuval Noah Harari"])] }), null);
  // "Project Hail Mary: A Novel" for "Project Hail Mary": read by the catalogue's narrator, or not.
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-porter", "Project Hail Mary: A Novel - Andy Weir", { narrator: "Ray Porter" })] }), magnetOf("phm-porter"));
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-other", "Project Hail Mary: A Novel - Andy Weir")] }), null);
  // The whole title needs none.
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-whole", "Project Hail Mary - Andy Weir")] }), magnetOf("phm-whole"));
});

test("an ASIN in a title: another book's is never the pick, the book's own is the evidence of its edition", async () => {
  // B0DCCBOOK2 is another book's on the catalogue; B004GJ4ZPU is this book's English release.
  assert.equal(await pickOf(LEVIATHAN, { abb: [english("lw-other-asin", "Leviathan Wakes [B0DCCBOOK2] - James S. A. Corey")] }), null);
  assert.equal(await pickOf(LEVIATHAN, { abb: [english("lw-own-asin", "Leviathan Wakes [B004GJ4ZPU] - James S. A. Corey")] }), magnetOf("lw-own-asin"));
  // A title that names neither author nor language: the bare title is not enough, the book's ASIN is.
  assert.equal(await pickOf(LEVIATHAN, { prowlarr: [{ id: "lw-bare", title: "Leviathan Wakes", infoHash: "d".repeat(40) }] }), null);
  assert.equal(await pickOf(LEVIATHAN, { prowlarr: [{ id: "lw-asin", title: "Leviathan Wakes [B004GJ4ZPU]", infoHash: "e".repeat(40) }] }), magnetOf("lw-asin"));
});

test("a book whose catalogue language is not English is picked in its language only", async () => {
  // "Der Schwarm": the catalogue has a German release only.
  assert.equal(await pickOf(SCHWARM, { abb: [english("schwarm-en", "Der Schwarm - Frank Schätzing")] }), null);
  assert.equal(await pickOf(SCHWARM, { abb: [english("schwarm-en", "Der Schwarm - Frank Schätzing"), english("schwarm-de", "Der Schwarm - Frank Schätzing", { language: "German" })] }), magnetOf("schwarm-de"));
});

test("the queries: the title, and the title with the author's last name", () => {
  assert.deepEqual(workSearchQueries({ title: "Excession", author: "Iain M. Banks" }), ["Excession", "Excession Banks"]);
  assert.deepEqual(workSearchQueries({ title: "Leviathan Wakes", author: "Corey, James S. A." }), ["Leviathan Wakes", "Leviathan Wakes Corey"]);
  assert.deepEqual(workSearchQueries({ title: "Beowulf", author: "Unknown author" }), ["Beowulf"]);
});
