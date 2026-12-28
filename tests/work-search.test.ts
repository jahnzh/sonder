// Add to library's searches for a book added on its own (#965, spec #964 part A): what an add queues, the one queue it
// shares with the series searches, the automatic pick and its holds, a download that is joined, Remove from library,
// Retry, what the Book page and Activity read of it, and what another account reads of it for a book both have (one
// library for every account, #968). The catalogue is the recorded AudiobookDB and Open Library
// answers (tests/audiobookdb-fixture.ts); every source is a fake below and no request leaves the process.
// AudioBookBay's answers go through the real listing parser, so a release reaches the rule as the source gives it.
import { test, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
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
const HOUR = 3_600_000;
const MINUTE = 60_000;
/**
 * Books of the catalogue with what a pick's evidence reads: the narrators and the length of its unabridged English
 * release, and its place in a series where it has one.
 */
const catalogueBook = (id: string, title: string, author: string, narrators: string | string[], lengthMs: number, place?: { series: string; position: number } | null, subtitle?: string) => {
  const series = place ? [{ series: { id: `sr-${id}`, name: place.series }, position: { label: String(place.position), sortKey: place.position } }] : undefined;
  control.books.set(`bk-${id}`, fixtureBook(`bk-${id}`, title, author, { releases: [{ id: `rl-${id}` }], ...(series ? { series } : {}), ...(subtitle ? { subtitle } : {}) }));
  const [first, ...others] = [narrators].flat();
  const release = fixtureRelease(`rl-${id}`, `bk-${id}`, first, lengthMs, "English", null, 10);
  control.releases.set(`rl-${id}`, { ...release, people: [...release.people, ...others.map((name) => ({ ...release.people[0], name }))] });
  return `work-abdb-bk-${id}`;
};
// The six books of the corpus (tests/fixtures/work-search-listings.json), each with its real unabridged English release.
const HUNGER_GAMES = catalogueBook("hunger-games", "The Hunger Games", "Suzanne Collins", "Carolyn McCormick", 11 * HOUR + 11 * MINUTE, { series: "The Hunger Games", position: 1 });
const DUNE = catalogueBook("dune", "Dune", "Frank Herbert", ["Scott Brick", "Orlagh Cassidy", "Euan Morton", "Simon Vance", "Ilyana Kadushin"], 21 * HOUR + 2 * MINUTE, { series: "Dune", position: 1 });
const SAPIENS = catalogueBook("sapiens", "Sapiens: A Brief History of Humankind", "Yuval Noah Harari", "Derek Perkins", 15 * HOUR + 17 * MINUTE);
const STAND = catalogueBook("stand", "The Stand", "Stephen King", "Grover Gardner", 47 * HOUR + 47 * MINUTE);
const HAIL_MARY = catalogueBook("hail-mary", "Project Hail Mary", "Andy Weir", "Ray Porter", 16 * HOUR + 10 * MINUTE);
const MISTBORN = catalogueBook("mistborn", "Mistborn: The Final Empire", "Brandon Sanderson", "Michael Kramer", 24 * HOUR + 39 * MINUTE, { series: "Mistborn", position: 1 });
// Books whose series is named after its first book, or that are named after their series.
// The catalogue names this book's subtitle as production's does: its series and place, which says nothing (#976).
const CARL = catalogueBook("carl", "Dungeon Crawler Carl", "Matt Dinniman", "Jeff Hays", 13 * HOUR + 31 * MINUTE, { series: "Dungeon Crawler Carl", position: 1 }, "Dungeon Crawler Carl, Book 1");
const TWO_TOWERS = catalogueBook("two-towers", "The Lord of the Rings: The Two Towers", "J.R.R. Tolkien", "Rob Inglis", 16 * HOUR + 40 * MINUTE, { series: "The Lord of the Rings", position: 2 });
const WELL = catalogueBook("well", "Mistborn: The Well of Ascension", "Brandon Sanderson", "Michael Kramer", 28 * HOUR + 57 * MINUTE, { series: "Mistborn", position: 2 });
// Books whose work stores the main title only and whose subtitle the catalogue names (#976), as production's entries do.
const REALISM = catalogueBook("realism", "Capitalist Realism", "Mark Fisher", ["Tom Lawrence", "Russell Brand"], 4 * HOUR + 11 * MINUTE, null, "Is There No Alternative?");
const HARMONIZED = catalogueBook("harmonized", "We Have Been Harmonized", "Kai Strittmatter", "Matthew Waterson", 10 * HOUR + 31 * MINUTE, null, "Life in China's Surveillance State");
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
const { fetchTopKIntoEbookSet, setEbookSetDeps, resetEbookSetDeps } = await import("../server/ebook-set.ts");
const { setPaused } = await import("../server/activity-pause.ts");
const { magnetHash, RELEASE_TAKEN, setAcquireDeps } = await import("../server/acquisitions.ts");
const { getWorkMediaState } = await import("../server/work-media-state.ts");
const { searchQueuePlaces } = await import("../server/search-queue.ts");
const { isBookAlone, queueWorkSearch, releaseIsBook, workAudioFacts, workSearchQueries } = await import("../server/work-search.ts");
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

/**
 * As the real acquire: a link already downloading is that download again, for this user too; one that downloads for
 * another book is refused (409) to an account with no part in it (#966: not the administrator, not one of its accounts).
 */
const fakeAcquire = (async (magnet: string, metadata?: { workId?: string; userId?: number; title?: string }) => {
  // A MyAnonamouse link (`mam:<id>`) has no hash until its torrent is fetched.
  const hash = magnet.startsWith("magnet:") ? magnetHash(magnet) : randomUUID();
  const user = metadata?.userId ?? ADMIN_ID;
  const taken = sqlite.prepare("SELECT id, work_id AS workId FROM acquisitions WHERE hash=?").get(hash) as { id: string; workId: string | null } | undefined;
  if (taken && taken.workId !== (metadata?.workId ?? null) && user !== ADMIN_ID && !sqlite.prepare("SELECT 1 FROM user_acquisitions WHERE user_id=? AND acquisition_id=?").get(user, taken.id))
    throw Object.assign(new Error(RELEASE_TAKEN), { statusCode: 409 });
  acquired.push({ magnet, workId: metadata?.workId, userId: metadata?.userId });
  const existing = taken?.id;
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
  resetEbookSetDeps();
  assert.equal(externalRequests, 0, "no request left the process");
});

after(async () => {
  globalThis.fetch = originalFetch;
  resetSeriesAcquisitionDeps();
  await app.close();
  sqlite.close();
});

type Search = { status: string; place: number | null; retrying: boolean; retryAt: number | null; reason: string | null; shared?: true };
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
    assert.equal((await add(admin, workId)).workId, workId);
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

// The catalogue's books of the pick tests are made works at once. An add by the administrator links a catalogue book to
// an unlinked work of the same main title, and the tests below make such works of their own ("w-fellowship").
pause();
for (const workId of [HUNGER_GAMES, DUNE, SAPIENS, STAND, HAIL_MARY, MISTBORN, CARL, TWO_TOWERS, WELL, REALISM, HARMONIZED]) assert.equal((await add(admin, workId)).workId, workId);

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

  // The audiobook's queries keep their order, whichever source is asked first.
  resume();
  await tickSeriesAcquisition();
  assert.deepEqual(asked("audio"), ["Excession", "Excession Banks"]);
  assert.deepEqual(asked("ebook"), ["Excession"]);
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
  assert.deepEqual(asked("ebook"), ["Excession"], "the ebook search had already started alongside audio");
});

for (const kind of ["direct file", "cached torrent", "torrent"]) {
  test(`Remove during the paired ebook lookup prevents a stale ${kind} even after re-adding`, async () => {
    const held = holdSearch();
    const calls: string[] = [];
    const effects: string[] = [];
    // Exercise the queue's actual fetch with only the source list and provider answers replaced.
    setSeriesAcquisitionDeps({
      fetchEbooks: (workId, source, options) => fetchTopKIntoEbookSet(workId, source, {
        ...options,
        sources: kind === "direct file" ? ["libgen", "libgenrs"] : kind === "cached torrent" ? ["libgen", "prowlarr"] : ["prowlarr"],
      }),
    });
    setEbookSetDeps({
      search: async (source) => {
        calls.push(source);
        await held.opened;
        return { website: "", files: [{
          source, md5: "a".repeat(32), title: "Excession", authors: ["Iain M. Banks"], extension: "epub",
          language: "English", size: null, year: null, coverUrl: null, url: "https://example.test/book", cached: true,
        }] };
      },
      save: async () => {
        effects.push("save");
        throw new Error("Bad EPUB");
      },
      startTorrent: async (_file, _work, userId) => {
        effects.push(`torrent:${userId}`);
        return { id: "fake" };
      },
    });
    await add(admin, EXCESSION);
    await held.asked;
    assert.equal(calls.length, 1);
    assert.deepEqual(jobs().map((job) => job.status), ["searching", "searching"]);
    pause();
    assert.equal((await call(admin, "DELETE", `/api/works/${EXCESSION}/library`)).statusCode, 200);
    await add(reader, EXCESSION);
    await add(admin, EXCESSION);
    held.open();
    await tickSeriesAcquisition();
    assert.deepEqual(effects, []);
    assert.equal(calls.length, 1, "the removed job asked no further source");
    assert.deepEqual(jobs().map((job) => job.status), ["pending", "pending", "pending", "pending"]);

    resume();
    await tickSeriesAcquisition();
    if (kind === "direct file") {
      assert.deepEqual(effects, ["save", "save", "save", "save"]);
      assert.equal((await call(reader, "POST", `/api/works/${EXCESSION}/searches/ebook/retry`)).statusCode, 200);
      await tickSeriesAcquisition();
      assert.equal(effects.length, 6, "a real retry still reaches both sources");
    } else {
      assert.deepEqual(effects, [`torrent:${READER_ID}`, `torrent:${ADMIN_ID}`]);
    }
  });
}

test("Remove while acquire awaits MAM ebook metadata prevents the download claim", async () => {
  const { mam, mamEbookKey } = await import("../server/sources/myanonamouse.ts");
  const torrent = readFileSync(new URL("./fixtures/myanonamouse/892986.torrent", import.meta.url));
  let requested!: (id: number) => void;
  const metadataRequest = new Promise<number>((resolve) => { requested = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setSeriesAcquisitionDeps({
    fetchEbooks: (workId, source, options) => fetchTopKIntoEbookSet(workId, source, { ...options, sources: ["mam"] }),
  });
  setEbookSetDeps({
    search: async () => ({ website: "", files: [{
      source: "mam", md5: mamEbookKey(892986), title: "Excession", authors: ["Iain M. Banks"], extension: "epub",
      language: "English", size: null, year: null, coverUrl: null, url: "https://example.test/book",
    }] }),
  });
  // Use the real startEbookTorrent and acquire. Only MAM's metadata response waits.
  setAcquireDeps({ mamTorrentFile: async (id) => {
    requested(id);
    await gate;
    return torrent;
  } });
  try {
    await add(admin, EXCESSION);
    const run = tickSeriesAcquisition();
    assert.equal(await Promise.race([metadataRequest, run]), 892986);
    assert.equal((await call(admin, "DELETE", `/api/works/${EXCESSION}/library`)).statusCode, 200);
    release();
    await run;
    assert.deepEqual(jobs(), []);
    assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 0);
    assert.equal(sqlite.prepare("SELECT count(*) FROM user_acquisitions").pluck().get(), 0);
  } finally {
    release();
    setAcquireDeps({ mamTorrentFile: (id) => mam().torrentFile(id) });
  }
});

test("every account that may get media queues its own searches, and its pick is downloaded for it", async () => {
  releases = [english("exc-en", "Excession - Iain M. Banks")];
  assert.deepEqual(await add(reader, EXCESSION), { ok: true, workId: EXCESSION });
  assert.deepEqual(jobs().map((job) => [job.userId, job.kind]), [[READER_ID, "audio"], [READER_ID, "ebook"]]);
  await tickSeriesAcquisition();
  assert.deepEqual(acquired, [{ magnet: magnetOf("exc-en"), workId: EXCESSION, userId: READER_ID }]);
  assert.equal((await workOf(reader, EXCESSION)).mediaState?.state, "queued");
});

test("an account that may not get media queues nothing, and may not retry", async () => {
  // The one rule of Get lets every account (`userMayGetMedia`); a rule that refuses one is asked here as the queue asks it.
  setSeriesAcquisitionDeps({ acquire: fakeAcquire, seriesAudioDeps: audioDeps, canAcquireMedia: (userId) => userId === ADMIN_ID });
  assert.deepEqual(await add(reader, EXCESSION), { ok: true, workId: EXCESSION });
  assert.equal((await workOf(reader, EXCESSION)).inLibrary, true);
  assert.deepEqual(jobs(), []);
  assert.equal((await call(reader, "POST", `/api/works/${EXCESSION}/searches/audio/retry`)).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: `/api/works/${EXCESSION}/searches/audio/retry` })).statusCode, 401, "no session");
  await tickSeriesAcquisition();
  assert.deepEqual([asked("audio"), asked("ebook")], [[], []]);
});

test("an account reads and retries only its own searches, and reads a search's error as an account does", async () => {
  // The source's own words, which name an address on the server: the administrator's to read.
  const raw = "connect ECONNREFUSED 127.0.0.1:9696 while asking http://prowlarr.internal:9696/api";
  const client = "spawn /usr/bin/transmission-remote ENOENT";
  ebookSearch = async () => {
    throw new Error(client);
  };
  await add(admin, BRIDGE);
  await tickSeriesAcquisition();
  assert.deepEqual(jobs().map((job) => [job.userId, job.kind, job.status, job.error]), [[ADMIN_ID, "ebook", "failed", client]]);
  assert.equal((await workOf(admin, BRIDGE)).searches?.ebook?.reason, client);
  // The other account has the book too, and no search of its own yet: it reads none, and has none to retry.
  pause();
  await add(reader, BRIDGE);
  sqlite.prepare("DELETE FROM work_search_jobs WHERE user_id=?").run(READER_ID);
  assert.equal((await workOf(reader, BRIDGE)).searches, undefined);
  assert.equal((await call(reader, "POST", `/api/works/${BRIDGE}/searches/ebook/retry`)).statusCode, 404);
  assert.deepEqual(jobs().map((job) => [job.userId, job.status]), [[ADMIN_ID, "failed"]], "the administrator's search is untouched");
  // Its own failed search: a source out of reach is one plain line, any other failure has no reason.
  const own = queueWorkSearch(READER_ID, BRIDGE, "ebook");
  const fail = (error: string) => sqlite.prepare("UPDATE work_search_jobs SET status='failed', error=? WHERE id=?").run(error, own);
  fail(raw);
  assert.deepEqual((await workOf(reader, BRIDGE)).searches?.ebook, { status: "failed", place: null, retrying: false, retryAt: null, reason: "A source could not be reached." });
  // The port with its address: a bare 9696 also matches a timestamp (every one between 03:33 and 06:20 UTC on 11 Dec 2026).
  assert.doesNotMatch((await call(reader, "GET", "/api/library")).body, /127\.0\.0\.1:9696|prowlarr\.internal/);
  fail(client);
  assert.equal((await workOf(reader, BRIDGE)).searches?.ebook?.reason, null);
  fail("Library Genesis is limiting requests.");
  assert.equal((await workOf(reader, BRIDGE)).searches?.ebook?.reason, "Library Genesis is limiting requests.");
  // Retry queues the caller's own search only.
  assert.deepEqual((await call(reader, "POST", `/api/works/${BRIDGE}/searches/ebook/retry`)).json(), { ok: true });
  assert.deepEqual(jobs().map((job) => [job.userId, job.status]), [[ADMIN_ID, "failed"], [READER_ID, "pending"]]);
});

test("another account's search that waits or runs shows on a book both have, as waiting or running and no more (#968)", async () => {
  pause();
  await add(admin, EXCESSION);
  const audio = jobs(EXCESSION).find((job) => job.kind === "audio")!;
  const setAudio = (status: string, error: string | null, retryAt: number | null) =>
    sqlite.prepare("UPDATE work_search_jobs SET status=?, error=?, retry_at=? WHERE id=?").run(status, error, retryAt, audio.id);
  const none = { retrying: false, retryAt: null, reason: null };
  // Want to read puts the book in the reader's library and queues no search of its own (decision 4).
  assert.equal((await call(reader, "PUT", `/api/works/${EXCESSION}/want-to-read`)).statusCode, 200);
  assert.deepEqual(jobs().map((job) => job.userId), [ADMIN_ID, ADMIN_ID]);
  // The administrator's searches, to the reader: marked as another account's, each with its place in the one queue.
  const waiting = { audio: { status: "pending", place: 1, ...none, shared: true }, ebook: { status: "pending", place: 2, ...none, shared: true } };
  assert.deepEqual((await workOf(reader, EXCESSION)).searches, waiting);
  const library = (await call(reader, "GET", "/api/library")).json() as Work[];
  assert.deepEqual(library.find((work) => work.workId === EXCESSION)?.searches, waiting);
  // To the account that started them they are its own.
  assert.deepEqual((await workOf(admin, EXCESSION)).searches, { audio: { status: "pending", place: 1, ...none }, ebook: { status: "pending", place: 2, ...none } });

  // One that waits to try its source again: that it does and when, never the stored error, which names an address on the server.
  const raw = "connect ECONNREFUSED 127.0.0.1:9696 while asking http://prowlarr.internal:9696/api";
  const retryAt = Date.now() + HOUR;
  setAudio("pending", raw, retryAt);
  assert.deepEqual((await workOf(reader, EXCESSION)).searches?.audio, { status: "pending", place: null, retrying: true, retryAt, reason: null, shared: true });
  for (const url of [`/api/works/${EXCESSION}`, "/api/library"]) assert.doesNotMatch((await call(reader, "GET", url)).body, /ECONNREFUSED|127\.0\.0\.1:9696|prowlarr/);
  assert.equal((await workOf(admin, EXCESSION)).searches?.audio?.reason, raw, "the administrator reads his own search's error as stored");

  // One that runs.
  setAudio("searching", null, null);
  assert.deepEqual((await workOf(reader, EXCESSION)).searches, { audio: { status: "searching", place: null, ...none, shared: true }, ebook: { status: "pending", place: 2, ...none, shared: true } });

  // Retry stays with the account that started the search: the reader has none to retry, and the row is untouched.
  setAudio("failed", raw, null);
  assert.equal((await call(reader, "POST", `/api/works/${EXCESSION}/searches/audio/retry`)).statusCode, 404);
  assert.deepEqual(jobs(EXCESSION).map((job) => [job.userId, job.kind, job.status]), [[ADMIN_ID, "audio", "failed"], [ADMIN_ID, "ebook", "pending"]]);
  // A failed search of another account reads as none: no line, no reason.
  assert.deepEqual((await workOf(reader, EXCESSION)).searches, { audio: null, ebook: { status: "pending", place: 1, ...none, shared: true } });
  assert.doesNotMatch((await call(reader, "GET", `/api/works/${EXCESSION}`)).body, /ECONNREFUSED|127\.0\.0\.1:9696|prowlarr/);
  sqlite.prepare("UPDATE work_search_jobs SET status='failed', error=? WHERE work_id=?").run(raw, EXCESSION);
  assert.equal((await workOf(reader, EXCESSION)).searches, undefined);

  // A book the account does not have (removed from its library): none of another account's searches, as before.
  sqlite.prepare("UPDATE work_search_jobs SET status='pending', error=NULL WHERE work_id=?").run(EXCESSION);
  assert.equal((await call(reader, "DELETE", `/api/works/${EXCESSION}/library`)).statusCode, 200);
  assert.equal((await workOf(reader, EXCESSION)).inLibrary, false);
  assert.equal((await workOf(reader, EXCESSION)).searches, undefined);
  assert.deepEqual(jobs(EXCESSION).map((job) => [job.userId, job.status]), [[ADMIN_ID, "pending"], [ADMIN_ID, "pending"]], "the reader's removal drops none of the administrator's searches");
});

test("an account's own search stands before another account's; another's that waits or runs stands before its own failed one (#968)", async () => {
  pause();
  await add(admin, EXCESSION);
  // Each account that adds the book queues its own searches (part A): the reader's wait behind the administrator's.
  await add(reader, EXCESSION);
  assert.deepEqual(jobs().map((job) => [job.userId, job.kind, job.status]), [
    [ADMIN_ID, "audio", "pending"], [ADMIN_ID, "ebook", "pending"], [READER_ID, "audio", "pending"], [READER_ID, "ebook", "pending"],
  ]);
  const none = { retrying: false, retryAt: null, reason: null };
  assert.deepEqual((await workOf(reader, EXCESSION)).searches, { audio: { status: "pending", place: 3, ...none }, ebook: { status: "pending", place: 4, ...none } });
  assert.deepEqual((await workOf(admin, EXCESSION)).searches, { audio: { status: "pending", place: 1, ...none }, ebook: { status: "pending", place: 2, ...none } });

  // The reader's audiobook search failed while the administrator's still waits: the row says a search waits, with Get
  // and no Retry, which would start the same search a second time.
  const own = jobs().find((job) => job.userId === READER_ID && job.kind === "audio")!;
  sqlite.prepare("UPDATE work_search_jobs SET status='failed', error='Library Genesis is limiting requests.' WHERE id=?").run(own.id);
  assert.deepEqual((await workOf(reader, EXCESSION)).searches, { audio: { status: "pending", place: 1, ...none, shared: true }, ebook: { status: "pending", place: 3, ...none } });
  // That search over, the reader's own failure is back with its reason, and Retry queues the reader's own search again.
  sqlite.prepare("UPDATE work_search_jobs SET status='done' WHERE user_id=? AND work_id=? AND kind='audio'").run(ADMIN_ID, EXCESSION);
  assert.deepEqual((await workOf(reader, EXCESSION)).searches?.audio, { status: "failed", place: null, ...none, reason: "Library Genesis is limiting requests." });
  assert.deepEqual((await call(reader, "POST", `/api/works/${EXCESSION}/searches/audio/retry`)).json(), { ok: true });
  assert.deepEqual(jobs().filter((job) => job.kind === "audio").map((job) => [job.userId, job.status]), [[ADMIN_ID, "done"], [READER_ID, "pending"]]);
});

test("Get on a book another account searches for: one download, which that search joins without asking a source (#968)", async () => {
  pause();
  await add(admin, EXCESSION);
  assert.equal((await call(reader, "PUT", `/api/works/${EXCESSION}/want-to-read`)).statusCode, 200);
  assert.equal((await workOf(reader, EXCESSION)).searches?.audio?.shared, true);
  // The reader's own Get, while the administrator's search waits.
  const own = magnetOf("the-readers-choice");
  await fakeAcquire(own, { workId: EXCESSION, userId: READER_ID, title: "Excession" });
  acquired = [];
  releases = [english("exc-en", "Excession - Iain M. Banks")];
  resume();
  await tickSeriesAcquisition();
  // The search's turn: the download on its way is that download again for the administrator, and no source is asked.
  assert.deepEqual(acquired, [{ magnet: own, workId: EXCESSION, userId: ADMIN_ID }]);
  assert.deepEqual(asked("audio"), []);
  assert.equal(sqlite.prepare("SELECT count(*) FROM acquisitions").pluck().get(), 1);
  assert.deepEqual(sqlite.prepare("SELECT user_id FROM user_acquisitions ORDER BY user_id").pluck().all(), [ADMIN_ID, READER_ID].sort((a, b) => a - b));
  // Both read the one download on its way, and no search line is left for the audiobook.
  for (const cookie of [admin, reader]) {
    const work = await workOf(cookie, EXCESSION);
    assert.equal(work.mediaState?.state, "queued");
    assert.equal(work.searches?.audio ?? null, null);
  }
});

test("a pick that already downloads for another book of another account is refused: the search ends Not added, not failed", async () => {
  // The administrator's download of the release is on its way, for another book.
  const other = ownWork("w-other-book", "Another Book", "Ada Author");
  await fakeAcquire(magnetOf("exc-en"), { workId: other, userId: ADMIN_ID, title: "Another Book" });
  acquired = [];
  releases = [english("exc-en", "Excession - Iain M. Banks")];
  await add(reader, EXCESSION);
  await tickSeriesAcquisition();
  assert.deepEqual(acquired, [], "no download for the account");
  assert.deepEqual(jobs(EXCESSION).map((job) => [job.userId, job.kind, job.status, job.error]), [[READER_ID, "audio", "done", null], [READER_ID, "ebook", "done", null]]);
  assert.equal(getWorkMediaState(READER_ID, EXCESSION)?.holdReason, "empty_search");
  assert.deepEqual((await workOf(reader, EXCESSION)).mediaState, { state: "missing", holdReason: "empty_search", acquisition: null });
  assert.equal(sqlite.prepare("SELECT count(*) FROM user_acquisitions WHERE user_id=?").pluck().get(READER_ID), 0);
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

test("a paired ebook failure leaves audio running once and the next title waits 30 seconds after audio finishes", async () => {
  const held = holdSearch();
  const sleeps: number[] = [];
  let now = Date.now();
  setSeriesAcquisitionDeps({ intervalMs: 30_000, now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; } });
  ebookSearch = async () => { throw new Error("Bad EPUB"); };
  releases = [english("exc-en", "Excession - Iain M. Banks")];
  await add(admin, EXCESSION);
  await held.asked;
  await add(admin, EXCESSION);
  await add(admin, BRIDGE);
  const joined = tickSeriesAcquisition();
  assert.deepEqual(jobs().map((job) => job.status), ["searching", "failed", "pending"]);
  assert.deepEqual(asked("ebook"), ["Excession"]);
  assert.deepEqual(sleeps, []);
  now += 60_000;
  held.open();
  await joined;
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(asked("ebook"), ["Excession", "The Bridge"]);
  assert.deepEqual(asked("audio"), ["Excession", "Excession Banks"]);
  assert.equal(acquired.length, 1);
  assert.deepEqual(jobs(EXCESSION).map((job) => [job.status, job.error]), [["done", null], ["failed", "Bad EPUB"]]);
});

test("an ebook at the front can pair with audio and retry alone after its source rests", async () => {
  pause();
  await add(admin, EXCESSION);
  const [audio, ebook] = jobs();
  sqlite.prepare("UPDATE work_search_jobs SET queued_at=? WHERE id=?").run(audio.queuedAt - 1, ebook.id);
  let now = Date.now();
  const retryAt = now + 600_000;
  setSeriesAcquisitionDeps({ now: () => now });
  const answer = ebookSearch;
  ebookSearch = async () => { throw Object.assign(new Error("Library Genesis is limiting requests"), { retryAt }); };
  resume();
  const run = tickSeriesAcquisition();
  assert.deepEqual(jobs().map((job) => job.status), ["searching", "searching"]);
  await run;
  assert.deepEqual(jobs().map((job) => [job.status, job.retryAt]), [["done", null], ["pending", retryAt]]);
  ebookSearch = answer;
  now = retryAt - 1;
  await tickSeriesAcquisition();
  assert.deepEqual(asked("ebook"), ["Excession"]);
  now = retryAt;
  await tickSeriesAcquisition();
  assert.deepEqual(asked("ebook"), ["Excession", "Excession"]);
  assert.deepEqual(asked("audio"), ["Excession", "Excession Banks"]);
  assert.deepEqual(jobs().map((job) => job.status), ["done", "done"]);
});

test("a pair cannot jump a title, cross accounts or start a retry early", async () => {
  pause();
  await add(admin, EXCESSION);
  await add(reader, EXCESSION);
  await add(admin, BRIDGE);
  // Audio, another title, ebook, then the other account's audio and its resting ebook.
  const [audio, ebook, otherAudio, otherEbook, bridge] = jobs();
  for (const [index, job] of [audio, bridge, ebook, otherAudio, otherEbook].entries())
    sqlite.prepare("UPDATE work_search_jobs SET queued_at=? WHERE id=?").run(index, job.id);
  let now = Date.now();
  sqlite.prepare("UPDATE work_search_jobs SET retry_at=? WHERE id=?").run(now + 600_000, otherEbook.id);
  const turns: string[][] = [];
  setSeriesAcquisitionDeps({
    intervalMs: 30_000, now: () => now,
    sleep: async (ms) => {
      turns.push(jobs().filter((job) => job.status === "done").map((job) => job.id));
      now += ms;
    },
  });
  resume();
  await tickSeriesAcquisition();
  assert.deepEqual(turns, [[audio.id], [audio.id, bridge.id], [audio.id, ebook.id, bridge.id]]);
  assert.deepEqual(jobs().map((job) => job.status), ["done", "done", "done", "pending", "done"]);
  assert.deepEqual(asked("ebook"), ["The Bridge", "Excession"]);
});

test("Activity shows both blocked searches running and the series and next title waiting in order", async () => {
  // Both sources must have started before either is allowed to answer.
  const held = holdSearch();
  const answer = ebookSearch;
  ebookSearch = async (workId) => {
    await held.opened;
    return answer(workId);
  };
  await add(admin, EXCESSION);
  await held.asked;
  assert.deepEqual(asked("ebook"), ["Excession"]);
  await new Promise((resolve) => setTimeout(resolve, 3));
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await new Promise((resolve) => setTimeout(resolve, 3));
  await add(admin, BRIDGE);
  const seriesJob = sqlite.prepare("SELECT id, work_id AS workId, status, queued_at AS queuedAt FROM series_acquisition_jobs").get() as { id: string; workId: string; status: string; queuedAt: number };
  const [audio, ebook] = jobs(EXCESSION);
  const [bridge] = jobs(BRIDGE);
  assert.deepEqual([audio.status, ebook.status, seriesJob.status, bridge.status], ["searching", "searching", "pending", "pending"]);
  const places = searchQueuePlaces(sqlite, Date.now());
  assert.deepEqual([audio.id, ebook.id, seriesJob.id, bridge.id].map((id) => places.get(id) ?? null), [null, null, 3, 4]);
  assert.ok(ebook.queuedAt < seriesJob.queuedAt && seriesJob.queuedAt < bridge.queuedAt);
  // The Book page's rows and the Series page count the same line.
  assert.deepEqual((await workOf(admin, EXCESSION)).searches, {
    audio: { status: "searching", place: null, retrying: false, retryAt: null, reason: null },
    ebook: { status: "searching", place: null, retrying: false, retryAt: null, reason: null },
  });
  assert.equal((await workOf(admin, BRIDGE)).searches?.ebook?.place, 4);
  const series = (await call(admin, "GET", `/api/series/${SERIES_ID}`)).json() as { works: { id: string; acquisition: { audio: { place?: number | null } | null } | null }[] };
  assert.equal(series.works.find((work) => work.id === "bk-saga-1")?.acquisition?.audio?.place, 3);

  // Activity (the administrator's view): each search with its place, a book's own search named by its book and opening it.
  const deps = { sqlite, getSetting: () => undefined, pauseState: () => ({}), now: () => Date.now() } as never;
  const activity = await collectActivity(deps, { probes: false }, [seriesAcquisitionSource]);
  const fact = (item: (typeof activity.items)[number]) => (item.facts.kind === "series-acquisition" ? [item.facts.place ?? null, item.facts.seriesId ?? null] : []);
  assert.deepEqual(
    activity.items.map((item) => [item.title, item.detail, item.state, item.workId, ...fact(item)]).sort((a, b) => Number(a[4]) - Number(b[4]) || String(a[1]).localeCompare(String(b[1]))),
    [
      ["Excession", "Book audio", "running", EXCESSION, null, null],
      ["Excession", "Book ebook", "running", EXCESSION, null, null],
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
  assert.ok(Math.max(order[0], order[1]) < order[2] && order[2] < order[3], searched.join(", "));

  // Activity's Retry reaches a book's own failed search by its id; one that has not failed is refused.
  sqlite.prepare("UPDATE work_search_jobs SET status='failed', error='No answer' WHERE id=?").run(bridge.id);
  pause();
  const retried = await call(admin, "POST", "/api/activity/items/retry", { id: `series-acquisition:${bridge.id}` });
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(jobs(BRIDGE)[0].status, "pending");
  assert.equal((await call(admin, "POST", "/api/activity/items/retry", { id: `series-acquisition:${bridge.id}` })).statusCode, 409);
});

test("Pause lets both searches finish and holds the next title until the queue is on again", async () => {
  // The ebook finishes while the audiobook is still asking its sources.
  const held = holdSearch();
  await add(admin, EXCESSION);
  await add(admin, BRIDGE);
  await held.asked;
  assert.deepEqual(jobs().map((job) => [job.workId, job.kind, job.status]), [[EXCESSION, "audio", "searching"], [EXCESSION, "ebook", "done"], [BRIDGE, "ebook", "pending"]]);
  pause();
  hold = null;
  held.open();
  await tickSeriesAcquisition();
  assert.deepEqual(jobs().map((job) => job.status), ["done", "done", "pending"]);
  assert.deepEqual(asked("ebook"), ["Excession"]);

  // Whoever starts a run: a series saved, an add and a Retry start none while the queue is off.
  const saved = await call(admin, "POST", "/api/series", { id: SERIES_ID, bookIds: ["bk-saga-1"], searchAudio: true });
  assert.equal(saved.statusCode, 200, saved.body);
  await add(admin, WASP);
  sqlite.prepare("UPDATE work_search_jobs SET status='failed', error='No answer' WHERE work_id=?").run(BRIDGE);
  assert.equal((await call(admin, "POST", `/api/works/${BRIDGE}/searches/ebook/retry`)).statusCode, 200);
  await tickSeriesAcquisition();
  assert.deepEqual(asked("ebook"), ["Excession"]);
  assert.deepEqual(sqlite.prepare("SELECT status FROM series_acquisition_jobs").pluck().all(), ["pending"]);
  assert.ok(jobs().every((job) => job.status === "pending" || job.workId === EXCESSION));

  // On again, they run.
  searched.length = 0;
  resume();
  await tickSeriesAcquisition();
  assert.deepEqual(asked("ebook").sort(), ["The Bridge", "The Wasp Factory"]);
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

test("when a release is the book's: surely, with evidence of its edition, with strong evidence, or not", () => {
  const dune = { title: "Dune", author: "Frank Herbert", position: null };
  const herbert = ["Frank Herbert"];
  // A source that names authors: one of them is the book's by the whole name, in any order of its words.
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: herbert }), "sure");
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)", authors: ["Herbert, Frank"] }), "sure");
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Someone Else"] }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Brian Herbert"] }), false, "a last name alone is no one's");
  assert.equal(releaseIsBook({ ...dune, author: "Iain M. Banks", title: "Excession" }, { title: "Excession", authors: ["Russell Banks"] }), false);
  // Initials are one name however they are written; a name that only spells like initials is another's.
  const fellowship = { title: "The Lord of the Rings: The Fellowship of the Ring", author: "J.R.R. Tolkien", position: null };
  assert.equal(releaseIsBook(fellowship, { title: "The Lord of the Rings: The Fellowship of the Ring", authors: ["J. R. R. Tolkien"] }), "sure");
  assert.equal(releaseIsBook(fellowship, { title: "The Lord of the Rings: The Fellowship of the Ring", authors: ["JRR Tolkien"] }), "sure");
  assert.equal(releaseIsBook({ title: "Leviathan Wakes", author: "James S. A. Corey", position: 1 }, { title: "Leviathan Wakes", authors: ["James S A Corey"] }), "sure");
  const legacy = { title: "Legacy", author: "A. L. Smith", position: null };
  assert.equal(releaseIsBook(legacy, { title: "Legacy", authors: ["Al Smith"] }), false, "Al is a name, not A. L.");
  assert.equal(releaseIsBook(legacy, { title: "Legacy", authors: ["AL Smith"] }), "sure");

  // A source that names none: the author's whole name as a part of the title, or after "by"; else the author is weak.
  assert.equal(releaseIsBook(dune, { title: "Dune - Frank Herbert" }), "sure");
  assert.equal(releaseIsBook(dune, { title: "Frank Herbert - Dune" }), "sure");
  assert.equal(releaseIsBook(dune, { title: "Dune by Frank Herbert (Unabridged)" }), "sure");
  assert.equal(releaseIsBook(dune, { title: "Dune" }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)" }), "evidence");
  assert.equal(releaseIsBook(dune, { title: "Dune (Frank Herbert)" }), "evidence", "a name in brackets is taken off, and names no author surely");
  assert.equal(releaseIsBook(dune, { title: "Dune - Some Other" }), false, "more than the title, and not the author's name");
  assert.equal(releaseIsBook(dune, { title: "Dune - Brian Herbert" }), false, "another person of the last name");
  assert.equal(releaseIsBook(dune, { title: "Dune: House Atreides - Brian Herbert" }), false);
  // A last name alone counts for nothing, wherever it stands: in brackets, in another person's name, in "read by".
  assert.equal(releaseIsBook(dune, { title: "Dune Herbert" }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune (Brian Herbert) [ENG]" }), false);
  assert.equal(releaseIsBook({ title: "Alive", author: "Piers Paul Read", position: null }, { title: "Alive (read by Emma Galvin) [ENG]" }), "evidence");
  // A work with no author is the book's only with evidence, whatever the release names.
  for (const author of ["Unknown author", ""]) {
    const beowulf = { title: "Beowulf", author, position: null };
    assert.equal(releaseIsBook(beowulf, { title: "Beowulf" }), "evidence");
    assert.equal(releaseIsBook(beowulf, { title: "Beowulf", authors: ["Seamus Heaney"] }), "evidence");
    assert.equal(releaseIsBook(beowulf, { title: "Beowulf: A New Translation" }), false);
  }

  // The title is sure when the whole titles agree, however the release parts them.
  const sapiens = { title: "Sapiens: A Brief History of Humankind", author: "Yuval Noah Harari", position: null };
  const harari = ["Yuval Noah Harari"];
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens: A Brief History of Humankind", authors: harari }), "sure");
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens - A Brief History of Humankind - Yuval Noah Harari" }), "sure");
  // The book's main title without its subtitle is in doubt: strong evidence with the author, nothing without.
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens", authors: harari }), "strong");
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens - Yuval Noah Harari - Audiobook - Unabridged mp3" }), "strong");
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens" }), false, "the title and the author in doubt");
  // Two different subtitles, or a subtitle of the release's own, are another book; "A Novel" says nothing.
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens: A Graphic History", authors: harari }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune: House Atreides", authors: herbert }), false);
  const games = { title: "The Hunger Games", author: "Suzanne Collins", position: 1 };
  for (const title of ["The Hunger Games: Catching Fire", "The Hunger Games - Catching Fire", "The Hunger Games: Special Edition"])
    assert.equal(releaseIsBook(games, { title, authors: ["Suzanne Collins"] }), false, title);
  const hailMary = { title: "Project Hail Mary", author: "Andy Weir", position: null };
  assert.equal(releaseIsBook(hailMary, { title: "Project Hail Mary: A Novel", authors: ["Andy Weir"] }), "sure");
  assert.equal(releaseIsBook({ ...hailMary, title: "Project Hail Mary: A Novel" }, { title: "Project Hail Mary", authors: ["Andy Weir"] }), "sure");
  const zahn = ["Timothy Zahn"];
  assert.equal(releaseIsBook({ title: "Star Wars: Heir to the Empire", author: zahn[0], position: null }, { title: "Star Wars: Dark Force Rising", authors: zahn }), false);
  assert.equal(releaseIsBook({ title: "Star Wars: Thrawn", author: zahn[0], position: null }, { title: "Star Wars: Heir to the Empire", authors: zahn }), false);
  assert.equal(releaseIsBook(fellowship, { title: "The Lord of the Rings: The Two Towers", authors: ["J. R. R. Tolkien"] }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune Messiah", authors: herbert }), false, "another title");
  assert.equal(releaseIsBook({ title: "It", author: "Stephen King", position: null }, { title: "It Ends with Us", authors: ["Colleen Hoover"] }), false);
  assert.equal(releaseIsBook({ title: "Blade Runner", author: "Philip K. Dick", position: null }, { title: "Blade Runner 2049", authors: ["Philip K. Dick"] }), false, "a year beside the title is the title's");
  // A word of the book's own title is no note: a year, a number, a language.
  for (const [title, author] of [["1984", "George Orwell"], ["300", "Frank Miller"], ["The English Patient", "Michael Ondaatje"], ["2001: A Space Odyssey", "Arthur C. Clarke"]]) {
    assert.equal(releaseIsBook({ title, author, position: null }, { title, authors: [author] }), "sure", title);
    assert.equal(releaseIsBook({ title, author, position: null }, { title: `${author} - ${title} (Unabridged) [ENG]` }), "sure", title);
  }
  assert.equal(releaseIsBook({ title: "The Patient", author: "Michael Ondaatje", position: null }, { title: "The English Patient", authors: ["Michael Ondaatje"] }), false, "a language beside the title is the title's");
  assert.equal(releaseIsBook(dune, { title: "Dune - English - 2019 - Frank Herbert" }), "sure", "a part of nothing but notes");
  // The author's whole name with nothing but notes beside it is the author (#976); with any other word it is not.
  for (const title of ["Dune - Frank Herbert, 2019", "Dune - Frank Herbert 2019 English", "Dune - by Frank Herbert, 1965 (Audiobook)"]) assert.equal(releaseIsBook(dune, { title }), "sure", title);
  for (const title of ["Dune - Frank Herbert Messiah", "Dune - Brian Herbert, 2019", "Dune - Herbert, 2019", "Dune Frank Herbert, 2019"]) assert.equal(releaseIsBook(dune, { title }), false, title);

  // Bracket content is read: a note that says nothing about which book it is is taken off, any other leaves doubt.
  for (const title of ["Dune (2019) [MP3 64 kbps] (English)", "Dune [Audiobook] [B00B7NPRY8]", "Dune (Unabridged) {m4b, 400 MB}", "Dune [read by Scott Brick, Simon Vance and cast, 2007]", "Dune (Frank Herbert)"])
    assert.equal(releaseIsBook(dune, { title, authors: herbert }), "sure", title);
  for (const title of ["Dune (Movie Tie-in)", "Dune (Scott Brick)", "Dune (Catching Fire)", "Dune [2007 recording]", "Dune (Oxford Bookworms Level 2)"]) {
    assert.equal(releaseIsBook(dune, { title, authors: herbert }), "strong", title);
    assert.equal(releaseIsBook(dune, { title }), false, title);
  }

  // A place in a series: the book's own with its series says nothing, another is another book, one that cannot be
  // compared leaves doubt.
  const second = { title: "Caliban's War", author: "James S. A. Corey", position: 2, series: "The Expanse" };
  const corey = ["James S. A. Corey"];
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 2: Caliban's War", authors: corey }), "sure");
  assert.equal(releaseIsBook(second, { title: "The Expanse 2 - Caliban's War", authors: corey }), "sure");
  assert.equal(releaseIsBook(second, { title: "Caliban's War, Book 2 of The Expanse", authors: corey }), "sure");
  assert.equal(releaseIsBook(second, { title: "Caliban's War (The Expanse #2)" }), "evidence");
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 3: Caliban's War", authors: corey }), false);
  assert.equal(releaseIsBook(second, { title: "Caliban's War (The Expanse, Vol. 3)", authors: corey }), false);
  assert.equal(releaseIsBook({ ...second, series: null }, { title: "The Expanse, Book 2: Caliban's War", authors: corey }), false, "a head that is not known as the book's series");
  assert.equal(releaseIsBook({ ...second, series: null }, { title: "Caliban's War (The Expanse #2)", authors: corey }), "strong");
  assert.equal(releaseIsBook(dune, { title: "Dune - Book 2 - Dune Messiah", authors: herbert }), false, "another book of the series");
  assert.equal(releaseIsBook(dune, { title: "Dune (Dune Chronicles, Book 1)", authors: herbert }), "strong", "the book's place is not known");
  assert.equal(releaseIsBook({ ...dune, position: 1 }, { title: "Dune (Dune Chronicles, Book 1)", authors: herbert }), "sure");
  assert.equal(releaseIsBook({ ...dune, position: 1 }, { title: "Dune (Dune Chronicles #2)", authors: herbert }), false);
  assert.equal(releaseIsBook({ ...dune, position: 1 }, { title: "Frank Herbert - 01 - Dune" }), "sure");
  assert.equal(releaseIsBook(dune, { title: "Frank Herbert - 01 - Dune" }), false);
  const mistborn = { title: "Mistborn: The Final Empire", author: "Brandon Sanderson", position: 1, series: "Mistborn" };
  assert.equal(releaseIsBook(mistborn, { title: "Brandon Sanderson - Mistborn Book 1 - The Final Empire" }), "sure");
  assert.equal(releaseIsBook(mistborn, { title: "Mistborn: The Final Empire (Mistborn #1)", authors: ["Brandon Sanderson"] }), "sure");
  assert.equal(releaseIsBook(mistborn, { title: "Mistborn", authors: ["Brandon Sanderson"] }), "strong");
  assert.equal(releaseIsBook(mistborn, { title: "Mistborn: The Well of Ascension", authors: ["Brandon Sanderson"] }), false);
  assert.equal(releaseIsBook(mistborn, { title: "Mistborn (Audiobook)" }), false);
});

test("the catalogue's subtitle: the title with it is the book's whole title too, any other subtitle is another title", () => {
  const fisher = ["Mark Fisher"];
  const realism = { title: "Capitalist Realism", author: "Mark Fisher", position: null, subtitle: "Is There No Alternative?" };
  // However the release parts the two: a colon, a dash, or nothing.
  for (const title of ["Capitalist Realism: Is There No Alternative?", "Capitalist Realism - Is There No Alternative?", "Capitalist Realism Is There No Alternative", "Capitalist Realism: Is There No Alternative? (read by Russell Brand)"])
    assert.equal(releaseIsBook(realism, { title, authors: fisher }), "sure", title);
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative? - Mark Fisher, 2009 (Audiobook)" }), "sure", "the author as a part of its own");
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative?" }), "evidence", "no author named");
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative? Mark Fisher, 2009 (Audiobook)" }), false, "the author behind the subtitle with nothing between");
  const harmonized = { title: "We Have Been Harmonized", author: "Kai Strittmatter", position: null, subtitle: "Life in China's Surveillance State" };
  assert.equal(releaseIsBook(harmonized, { title: "We Have Been Harmonized Life in China's Surveillance State - Kai Strittmatter (2019) AudioBook" }), "sure");
  assert.equal(releaseIsBook(harmonized, { title: "We Have Been Harmonized Life in China's Surveillance State Kai Strittmatter (2019) AudioBook" }), false);
  // Nothing else moves: the main title alone, a bracket that is no note, the marks, the author.
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism", authors: fisher }), "sure", "the work's own title");
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative? (New Edition)", authors: fisher }), "strong");
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative? (New Edition)" }), false);
  for (const title of [
    "Capitalist Realism: Is There an Alternative?",
    "Capitalist Realism: Zero Books",
    "Capitalist Realism: Is There No Alternative? Revisited",
    "Capitalist Realism: Is There No Alternative?: Study Guide",
    "Capitalist Realism: Is There No Alternative? (Summary)",
    "Capitalist Realism: Is There No Alternative? Part 1",
    "Capitalist Realism: Is There No Alternative? (Abridged)",
    "Is There No Alternative?",
  ])
    assert.equal(releaseIsBook(realism, { title, authors: fisher }), false, title);
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative?", authors: ["Mark Fischer"] }), false, "another author");
  assert.equal(releaseIsBook(realism, { title: "Capitalist Realism: Is There No Alternative? - Matt Colquhoun" }), false, "another author as a part of the title");
  // Without the catalogue's subtitle the release's own subtitle is another title, as it was.
  for (const subtitle of [null, undefined, "", "  "])
    assert.equal(releaseIsBook({ ...realism, subtitle }, { title: "Capitalist Realism: Is There No Alternative?", authors: fisher }), false);
  // A work that stores the subtitle already reads as it did.
  const sapiens = { title: "Sapiens: A Brief History of Humankind", author: "Yuval Noah Harari", position: null, subtitle: "A Brief History of Humankind" };
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens: A Brief History of Humankind", authors: ["Yuval Noah Harari"] }), "sure");
  assert.equal(releaseIsBook(sapiens, { title: "Sapiens", authors: ["Yuval Noah Harari"] }), "strong");

  // A subtitle that is the book's series and place, or says nothing, adds nothing: no other book of the series passes.
  const dinniman = ["Matt Dinniman"];
  const carl = { title: "Dungeon Crawler Carl", author: "Matt Dinniman", position: 1, series: "Dungeon Crawler Carl" };
  for (const subtitle of ["Dungeon Crawler Carl, Book 1", "Book 1", "Book One", "A Dungeon Crawler Carl Novel", "Dungeon Crawler Carl", "A Novel", "The Dungeon Crawler Carl Series"]) {
    const book = { ...carl, subtitle };
    assert.equal(releaseIsBook(book, { title: "Dungeon Crawler Carl", authors: dinniman }), "sure", subtitle);
    for (const title of ["Dungeon Crawler Carl: Carl's Doomsday Scenario", "Dungeon Crawler Carl, Book 2", "Dungeon Crawler Carl: Dungeon Crawler Carl, Book 2", "Dungeon Crawler Carl 2", "Dungeon Crawler Carl: Book Two"])
      assert.equal(releaseIsBook(book, { title, authors: dinniman }), releaseIsBook(carl, { title, authors: dinniman }), `${subtitle} / ${title}`);
    assert.equal(releaseIsBook(book, { title: "Dungeon Crawler Carl: Carl's Doomsday Scenario", authors: dinniman }), false, subtitle);
    assert.equal(releaseIsBook(book, { title: "Dungeon Crawler Carl, Book 2", authors: dinniman }), false, subtitle);
  }
  assert.equal(releaseIsBook({ ...carl, subtitle: "Dungeon Crawler Carl, Book 1" }, { title: "Dungeon Crawler Carl: Dungeon Crawler Carl, Book 1", authors: dinniman }), "sure", "the book's own series and place, as before");
  const second = { title: "Caliban's War", author: "James S. A. Corey", position: 2, series: "The Expanse", subtitle: "Book 2 of The Expanse" };
  assert.equal(releaseIsBook(second, { title: "Caliban's War", authors: ["James S. A. Corey"] }), "sure");
  assert.equal(releaseIsBook(second, { title: "Leviathan Wakes: Book 2 of The Expanse", authors: ["James S. A. Corey"] }), false);
  assert.equal(releaseIsBook(second, { title: "The Expanse, Book 3: Caliban's War", authors: ["James S. A. Corey"] }), false);
});

test("a release that is not the whole book alone is never the book's, unless the mark is in the book's own title", () => {
  const dune = { title: "Dune", author: "Frank Herbert", position: null };
  const herbert = ["Frank Herbert"];
  for (const title of [
    // A shortened or reworked edition.
    "Dune (Abridged)", "Dune (Abr.)", "Dune (Abridgement)", "Dune (Abridgment)", "Dune (Condensed)", "Dune (Retold)", "Dune (Young Readers Edition)", "Dune (Adapted for Young Readers)",
    // An acted one.
    "Dune [BBC Radio Dramatisation]", "Dune (Dramatized)", "Dune: The Dramatization", "Dune (Radio Play)", "Dune - An Audio Drama", "Dune (Radio Theatre)", "Dune (Radio Theater)", "Dune (BBC Radio 4)",
    "Dune [GraphicAudio]", "Dune (Graphic Audio)", "Dune (Full Cast)",
    // A book about the book, or a taste of it.
    "Dune: A Study Guide", "Dune (Summary)", "Dune: Analysis", "Dune Workbook", "Dune: A Companion", "Dune (Sample)", "Dune (Excerpt)", "Dune (Preview)", "Dune: The Graphic Novel", "Dune (Blinkist)",
    "Dune (CliffsNotes)", "Dune (Book Review)",
    // A part of the book.
    "Dune (Part 2)", "Dune - Part 2", "Dune (Part 1 of 2)", "Dune (2 of 2)", "Dune (1 of 5)", "Dune [Disc 1]", "Dune Disc 14", "Dune CD 2", "Dune (6-Part Download)", "Dune (Chapter 1)", "Dune (chapters)",
    // More than the book.
    "Dune (Trilogy)", "Dune Trilogie", "Dune Duology", "Dune Quartet", "Dune Tetralogy", "Dune (Books 1-6)", "Dune (1-3)", "Dune [Books 1, 2 & 3]", "Dune Collection", "The Complete Dune", "Dune Box Set",
    "Dune Omnibus", "Dune (Intégrale)", "Dune [Scott Brick, 2008-2016]",
  ])
    assert.equal(releaseIsBook(dune, { title, authors: herbert }), false, title);
  assert.equal(releaseIsBook(dune, { title: "Dune: A Study Guide", authors: ["Frank Herbert", "SparkNotes"] }), false);
  assert.equal(releaseIsBook(dune, { title: "Dune", authors: ["Frank Herbert", "GraphicAudio"] }), false, "a mark among the names");
  assert.equal(releaseIsBook(dune, { title: "Dune (Unabridged)", authors: herbert }), "sure", "unabridged is no mark");
  assert.equal(releaseIsBook(dune, { title: "Dune (Un-abridged)", authors: herbert }), "sure");
  // The book's own word is no mark.
  assert.equal(releaseIsBook({ title: "The Companion", author: "Katie Alender", position: null }, { title: "The Companion", authors: ["Katie Alender"] }), "sure");
  const holmes = { title: "The Complete Sherlock Holmes", author: "Arthur Conan Doyle", position: null };
  assert.equal(releaseIsBook(holmes, { title: "The Complete Sherlock Holmes", authors: ["Arthur Conan Doyle"] }), "sure");
  assert.equal(releaseIsBook(holmes, { title: "The Complete Sherlock Holmes (Abridged)", authors: ["Arthur Conan Doyle"] }), false);
  const henry = { title: "Henry IV, Part 1", author: "William Shakespeare", position: null };
  assert.equal(releaseIsBook(henry, { title: "Henry IV, Part 1", authors: ["William Shakespeare"] }), "sure");
  assert.equal(releaseIsBook(henry, { title: "Henry IV, Part 2", authors: ["William Shakespeare"] }), false);
  assert.equal(isBookAlone("A Summary of Everything", "A Summary of Everything (Abridged)"), false);
  assert.equal(isBookAlone("A Summary of Everything", "A Summary of Everything"), true);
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

test("a title in doubt is downloaded only with strong evidence: the length of the book's release, never its narrator alone", async () => {
  // "Sapiens" for "Sapiens: A Brief History of Humankind" (15 h 17 min): as long as the catalogue's release, or not.
  const perkins = { narrator: "Derek Perkins" };
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(31, "Sapiens", ["Yuval Noah Harari"], { lengthMs: 15 * HOUR + 20 * MINUTE })] }), "mam:31");
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(32, "Sapiens", ["Yuval Noah Harari"], { ...perkins, lengthMs: 5 * HOUR })] }), null);
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(33, "Sapiens", ["Yuval Noah Harari"], perkins)] }), null, "the narrator alone");
  assert.equal(await pickOf(SAPIENS, { mam: [mamRow(34, "Sapiens", ["Yuval Noah Harari"])] }), null);
  // A note in brackets that says nothing about which book it is leaves no doubt; any other does.
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-note", "Project Hail Mary (Unabridged) [2021] - Andy Weir")] }), magnetOf("phm-note"));
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-porter", "Project Hail Mary (Movie Tie-in) - Andy Weir", { narrator: "Ray Porter" })] }), null);
  // "A Novel" says nothing, and the whole title needs nothing more.
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-novel", "Project Hail Mary: A Novel - Andy Weir")] }), magnetOf("phm-novel"));
  assert.equal(await pickOf(HAIL_MARY, { abb: [english("phm-whole", "Project Hail Mary - Andy Weir")] }), magnetOf("phm-whole"));
});

test("a length that contradicts the catalogue's is never downloaded, whatever else agrees", async () => {
  // "Project Hail Mary" by Andy Weir, read by Ray Porter: 16 h 10 min on the catalogue.
  const porter = { narrator: "Ray Porter" };
  const weir = ["Andy Weir"];
  assert.equal(await pickOf(HAIL_MARY, { mam: [mamRow(41, "Project Hail Mary", weir, { ...porter, lengthMs: 16 * HOUR + 11 * MINUTE })] }), "mam:41");
  assert.equal(await pickOf(HAIL_MARY, { mam: [mamRow(42, "Project Hail Mary", weir, { ...porter, lengthMs: 17 * HOUR + 30 * MINUTE })] }), "mam:42", "within a tenth");
  for (const lengthMs of [62_000, 10 * MINUTE, 8 * HOUR, 14 * HOUR, 18 * HOUR, 48 * HOUR])
    assert.equal(await pickOf(HAIL_MARY, { mam: [mamRow(43, "Project Hail Mary", weir, { ...porter, lengthMs })] }), null, `${lengthMs} ms`);
  // A release with no length is not contradicted.
  assert.equal(await pickOf(HAIL_MARY, { mam: [mamRow(44, "Project Hail Mary", weir)] }), "mam:44");
});

test("a part, a set, another edition, a sequel under the series' name or an author read from a last name is never downloaded", async () => {
  const collins = ["Suzanne Collins"];
  const king = ["Stephen King"];
  const mccormick = { narrator: "Carolyn McCormick" };
  const gardner = { narrator: "Grover Gardner" };
  const kramer = { narrator: "Michael Kramer" };
  const dune = ownWork("w-dune", "Dune", "Frank Herbert");
  const prowlarr = (id: string, title: string) => ({ prowlarr: [{ id, title, infoHash: hashOf(id) }] });
  const cases: [string, string, Sources][] = [
    // A part of the book, or more than the book, behind brackets or a dash.
    [STAND, "half the book", { mam: [mamRow(51, "The Stand (Part 1 of 2)", king, { ...gardner, lengthMs: 24 * HOUR })] }],
    [STAND, "half the book, with no length", { mam: [mamRow(52, "The Stand (Part 1 of 2)", king, gardner)] }],
    [ownWork("w-shogun", "Shogun", "James Clavell"), "half the book as (2 of 2)", { abb: [english("shogun-2", "Shogun (2 of 2) - James Clavell")] }],
    [STAND, "(Part 2)", { abb: [english("stand-part", "The Stand (Part 2) - Stephen King", gardner)] }],
    [STAND, "[Disc 1]", { abb: [english("stand-disc", "The Stand [Disc 1] - Stephen King", gardner)] }],
    [STAND, "half the book after a dash, same narrator", { mam: [mamRow(53, "The Stand - Part 2", king, { ...gardner, lengthMs: 23 * HOUR })] }],
    [STAND, "the whole title, at half the length", { mam: [mamRow(54, "The Stand", king, { ...gardner, lengthMs: 23 * HOUR })] }],
    [HUNGER_GAMES, "the trilogy in brackets", { abb: [english("hg-trilogy", "The Hunger Games (Trilogy) - Suzanne Collins", mccormick)] }],
    [HUNGER_GAMES, "the trilogy as (1-3)", { abb: [english("hg-range", "The Hunger Games (1-3) - Suzanne Collins", mccormick)] }],
    [HUNGER_GAMES, "the trilogy as [Books 1, 2 & 3]", { abb: [english("hg-books", "The Hunger Games [Books 1, 2 & 3] - Suzanne Collins", mccormick)] }],
    [HUNGER_GAMES, "the sequel named in brackets", { abb: [english("hg-fire", "The Hunger Games (Catching Fire) - Suzanne Collins", mccormick)] }],
    [HUNGER_GAMES, "the sequel as (Book 2: Catching Fire)", { abb: [english("hg-fire-2", "The Hunger Games (Book 2: Catching Fire) - Suzanne Collins", mccormick)] }],
    [HUNGER_GAMES, "the sequel as (Book 2)", { abb: [english("hg-2", "The Hunger Games (Book 2) - Suzanne Collins", mccormick)] }],
    // The series is named as its first book: a sequel or the whole series, with the series' narrator.
    [HUNGER_GAMES, "the sequel as Series: Title, same narrator", { mam: [mamRow(55, "The Hunger Games: Catching Fire", collins, { ...mccormick, lengthMs: 11 * HOUR + 37 * MINUTE })] }],
    [HUNGER_GAMES, "the sequel as Series - Title", { abb: [english("hg-dash", "The Hunger Games - Catching Fire - Suzanne Collins", mccormick)] }],
    [HUNGER_GAMES, "the sequel at nearly the book's length", { mam: [mamRow(56, "The Hunger Games: Catching Fire", collins, { narrator: "Tatiana Maslany", lengthMs: 11 * HOUR + 27 * MINUTE })] }],
    [CARL, "the next book under the series' name", { mam: [mamRow(57, "Dungeon Crawler Carl: Carl's Doomsday Scenario", ["Matt Dinniman"], { narrator: "Jeff Hays", lengthMs: 11 * HOUR + 27 * MINUTE })] }],
    [TWO_TOWERS, "the whole trilogy under the series' name", { mam: [mamRow(58, "The Lord of the Rings", ["J. R. R. Tolkien"], { narrator: "Rob Inglis", lengthMs: 54 * HOUR })] }],
    [TWO_TOWERS, "the series' name, read by its narrator, with no length", { mam: [mamRow(59, "The Lord of the Rings", ["J. R. R. Tolkien"], { narrator: "Rob Inglis" })] }],
    [WELL, "book 1 under the series' name, for book 2", { mam: [mamRow(60, "Mistborn", ["Brandon Sanderson"], { ...kramer, lengthMs: 24 * HOUR + 39 * MINUTE })] }],
    [WELL, "the series' name, read by its narrator, with no length", { mam: [mamRow(61, "Mistborn", ["Brandon Sanderson"], kramer)] }],
    // Another edition, or an adaptation.
    [ownWork("w-malala", "I Am Malala", "Malala Yousafzai"), "young readers edition", { abb: [english("malala", "I Am Malala (Young Readers Edition) - Malala Yousafzai")] }],
    [ownWork("w-lion", "The Lion, the Witch and the Wardrobe", "C. S. Lewis"), "radio theatre", { mam: [mamRow(62, "The Lion, the Witch and the Wardrobe (Radio Theatre)", ["C.S. Lewis"])] }],
    [ownWork("w-hobbit", "The Hobbit", "J.R.R. Tolkien"), "BBC Radio 4", { abb: [english("hobbit", "The Hobbit (BBC Radio 4) - J.R.R. Tolkien")] }],
    [ownWork("w-kings", "The Way of Kings", "Brandon Sanderson"), "GraphicAudio, a part", { abb: [english("kings", "The Way of Kings (1 of 5) [GraphicAudio] - Brandon Sanderson")] }],
    [ownWork("w-dracula", "Dracula", "Bram Stoker"), "a graded reader", { abb: [english("dracula", "Dracula (Oxford Bookworms Level 2) - Bram Stoker")] }],
    ...["Abr.", "Abridgement", "Condensed", "Adapted for Young Readers", "Retold", "Blinkist", "CliffsNotes", "Book Review", "Preview", "Chapter 1", "Full Cast", "Audio Drama", "Sample", "German Edition"].map(
      (note, index): [string, string, Sources] => [dune, `the note (${note})`, { abb: [english(`dune-note-${index}`, `Dune (${note}) - Frank Herbert`)] }],
    ),
    // The author.
    [ownWork("w-legacy-al", "Legacy", "A. L. Smith"), "Al Smith is not A. L. Smith", { abb: [english("legacy-al", "Legacy - Al Smith")] }],
    [ownWork("w-alive", "Alive", "Piers Paul Read"), "the last name is a word of read by", prowlarr("alive", "Alive (read by Emma Galvin) [ENG]")],
    [dune, "the last name in brackets, another Herbert", prowlarr("dune-brian", "Dune (Brian Herbert) [ENG]")],
    [dune, "the last name behind the title", prowlarr("dune-last", "Dune Herbert [ENG]")],
  ];
  for (const [workId, label, sources] of cases) assert.equal(await pickOf(workId, sources), null, label);
  // The same books are downloaded from their own listing.
  assert.equal(await pickOf(STAND, { mam: [mamRow(71, "The Stand", king, { ...gardner, lengthMs: 47 * HOUR + 47 * MINUTE })] }), "mam:71");
  assert.equal(await pickOf(HUNGER_GAMES, { abb: [english("hg-own", "The Hunger Games (The Hunger Games, Book 1) - Suzanne Collins")] }), magnetOf("hg-own"));
  assert.equal(await pickOf(WELL, { mam: [mamRow(72, "Mistborn", ["Brandon Sanderson"], { ...kramer, lengthMs: 28 * HOUR + 50 * MINUTE })] }), "mam:72", "the main title at the book's own length");
  assert.equal(await pickOf(dune, prowlarr("dune-own", "Frank Herbert - Dune [Unabridged] [ENG] (2019) MP3 64k")), magnetOf("dune-own"));
});

test("the catalogue's subtitle through the queue: the book's own listings with it are downloaded, and it opens no other book", async () => {
  const fisher = ["Mark Fisher"];
  const prowlarr = (id: string, title: string) => ({ prowlarr: [{ id, title, infoHash: hashOf(id) }] });
  const unread = { narrator: null };
  // The subtitle is the catalogue entry's: a work stores the main title only, and one with no entry has none.
  assert.equal(sqlite.prepare("SELECT title FROM works WHERE id=?").pluck().get(REALISM), "Capitalist Realism");
  assert.equal((await workAudioFacts(REALISM)).subtitle, "Is There No Alternative?");
  assert.equal((await workAudioFacts(DUNE)).subtitle, null);
  assert.equal((await workAudioFacts(ownWork("w-no-entry", "No entry", "Ada Author"))).subtitle, null);
  // The sources' listings for two books on 10 Dec 2026 (#976), each searched for alone, and what the search ends as.
  const listings: [string, Sources, string | null][] = [
    [REALISM, { mam: [mamRow(81, "Capitalist Realism: Is There No Alternative?", fisher, { narrator: "Russell Brand" })] }, "mam:81"],
    [REALISM, { abb: [english("realism-new", "Capitalist Realism: Is There No Alternative? (New Edition) - Mark Fisher", unread)] }, null],
    [REALISM, { abb: [english("realism-brand", "Capitalist Realism: Is There No Alternative? (read by Russell Brand) - Mark Fisher", unread)] }, magnetOf("realism-brand")],
    [REALISM, prowlarr("realism-p1", "Capitalist Realism: Is There No Alternative? Mark Fisher, 2009 (Audiobook)"), null],
    [REALISM, prowlarr("realism-p2", "Capitalist Realism: Is There No Alternative? - Mark Fisher, 2009 (Audiobook)"), null],
    [HARMONIZED, prowlarr("harmonized-p1", "We Have Been Harmonized Life in China's Surveillance State Kai Strittmatter (2019) AudioBook"), null],
    [HARMONIZED, prowlarr("harmonized-p2", "We Have Been Harmonized Life in China's Surveillance State - Kai Strittmatter (2019) AudioBook"), null],
    [CARL, { mam: [mamRow(82, "Dungeon Crawler Carl", ["Matt Dinniman"], { narrator: "Jeff Hays", lengthMs: 13 * HOUR + 32 * MINUTE })] }, "mam:82"],
  ];
  for (const [workId, sources, ends] of listings) assert.equal(await pickOf(workId, sources), ends, JSON.stringify(sources));
  // All of the book's listings at once, as a search answers them: MyAnonamouse's, which names the catalogue's narrator.
  const together = listings.filter(([workId]) => workId === REALISM).map(([, sources]) => sources);
  const all: Sources = { mam: together.flatMap((sources) => sources.mam ?? []), abb: together.flatMap((sources) => sources.abb ?? []), prowlarr: together.flatMap((sources) => sources.prowlarr ?? []) };
  assert.equal(await pickOf(REALISM, all), "mam:81");
  // "(New Edition)" leaves the title in doubt: it is downloaded with the length of the book's release, as any such title.
  assert.equal(await pickOf(REALISM, { mam: [mamRow(83, "Capitalist Realism: Is There No Alternative? (New Edition)", fisher, { lengthMs: 4 * HOUR + 12 * MINUTE })] }), "mam:83");
  // A Prowlarr title that names no language is downloaded with the catalogue's narrator as evidence, as any other.
  assert.equal(await pickOf(REALISM, prowlarr("realism-p3", "Capitalist Realism: Is There No Alternative? - Mark Fisher [read by Russell Brand]")), magnetOf("realism-p3"));

  const dinniman = ["Matt Dinniman"];
  const hays = { narrator: "Jeff Hays" };
  const never: [string, string, Sources][] = [
    [REALISM, "another subtitle", { mam: [mamRow(84, "Capitalist Realism: Is There Still No Alternative?", fisher, { narrator: "Russell Brand" })] }],
    [REALISM, "another subtitle, at the book's length", { mam: [mamRow(85, "Capitalist Realism: A Reader", fisher, { narrator: "Russell Brand", lengthMs: 4 * HOUR + 11 * MINUTE })] }],
    [REALISM, "more behind the subtitle", { abb: [english("realism-more", "Capitalist Realism: Is There No Alternative? Ten Years On - Mark Fisher")] }],
    [REALISM, "a study guide of it", { abb: [english("realism-guide", "Capitalist Realism: Is There No Alternative?: Study Guide - Mark Fisher")] }],
    [REALISM, "a summary of it", { mam: [mamRow(86, "Capitalist Realism: Is There No Alternative? (Summary)", fisher, { narrator: "Russell Brand" })] }],
    [REALISM, "a part of it", { mam: [mamRow(87, "Capitalist Realism: Is There No Alternative? Part 1", fisher, { narrator: "Russell Brand" })] }],
    [REALISM, "a part of it after a dash", { abb: [english("realism-part", "Capitalist Realism: Is There No Alternative? - Part 1 - Mark Fisher")] }],
    [REALISM, "the subtitle by another author", { mam: [mamRow(88, "Capitalist Realism: Is There No Alternative?", ["Matt Colquhoun"], { narrator: "Russell Brand" })] }],
    [REALISM, "the subtitle by another author, on AudioBookBay", { abb: [english("realism-other", "Capitalist Realism: Is There No Alternative? - Matt Colquhoun")] }],
    [REALISM, "the subtitle at twice the length", { mam: [mamRow(89, "Capitalist Realism: Is There No Alternative?", fisher, { lengthMs: 9 * HOUR })] }],
    [HARMONIZED, "another subtitle with nothing between", prowlarr("harmonized-other", "We Have Been Harmonized Life in the Surveillance State - Kai Strittmatter [read by Matthew Waterson]")],
    // The catalogue's subtitle of the series' first book is "<Series>, Book 1": book 2 stays another book.
    [CARL, "book 2 as Series: Title", { mam: [mamRow(90, "Dungeon Crawler Carl: Carl's Doomsday Scenario", dinniman, { ...hays, lengthMs: 13 * HOUR + 31 * MINUTE })] }],
    [CARL, "book 2 as Series, Book 2", { mam: [mamRow(91, "Dungeon Crawler Carl, Book 2", dinniman, { ...hays, lengthMs: 13 * HOUR + 31 * MINUTE })] }],
    [CARL, "book 2 as Series: Series, Book 2", { abb: [english("carl-2", "Dungeon Crawler Carl: Dungeon Crawler Carl, Book 2 - Matt Dinniman", hays)] }],
    [CARL, "book 2 as Series 2", { abb: [english("carl-2b", "Dungeon Crawler Carl 2 - Matt Dinniman", hays)] }],
  ];
  for (const [workId, label, sources] of never) assert.equal(await pickOf(workId, sources), null, label);
});

/** A real listing of a source (tests/fixtures/work-search-listings.json), as the app's own search routes gave it. */
type Listing = { book: string; source: "abb" | "mam" | "prowlarr"; title: string; author: string | null; narrator: string | null; language: string | null; lengthMs: number | null };
const LISTINGS = JSON.parse(readFileSync(new URL("./fixtures/work-search-listings.json", import.meta.url), "utf8")) as Listing[];
const lengthOf = (ms: number | null) => (ms ? `${Math.floor(ms / HOUR)} h ${Math.round((ms % HOUR) / MINUTE)} min` : "no length");
const listed = (listing: Listing) => [listing.source, listing.title, listing.author ?? "-", listing.narrator ?? "-", listing.language ?? "-", lengthOf(listing.lengthMs)].join(" | ");

test("the corpus: of the sources' real listings for six books, exactly these are downloaded", async () => {
  // Each listing is searched for alone, through the queue: the pick takes it, or the work is held "Not added".
  const accepted = async (book: string, workId: string) => {
    const lines: string[] = [];
    const listings = LISTINGS.filter((listing) => listing.book === book);
    assert.ok(listings.length > 5, `${book} has its listings`);
    for (const [index, listing] of listings.entries()) {
      const id = `${book}-${index}`;
      const { title, narrator, language, lengthMs } = listing;
      const sources: Sources =
        listing.source === "abb"
          ? { abb: [{ id, title: `${title} - ${listing.author}`.replace(/&/g, "&amp;").replace(/</g, "&lt;"), narrator, language }] }
          : listing.source === "mam"
            ? { mam: [mamRow(1000 + index, title, listing.author?.split(/,\s*/) ?? [], { narrator, language, lengthMs })] }
            : { prowlarr: [{ id, title, infoHash: hashOf(id) }] };
      if (await pickOf(workId, sources)) lines.push(listed(listing));
    }
    return [...new Set(lines)];
  };
  assert.equal(LISTINGS.length, 197);
  // Read one by one: each is that book, whole, in English. Every other listing of the fixture is left: the sequels and
  // prequels, the sets and series, the parts, the acted and special editions, the translations, another author's book
  // of the title, and a listing that names neither language nor anything of the book's edition.
  const cast = "Oliver Wyman, Orlagh Cassidy, Scott Brick, Scott Sowers, Simon Vance, Jason Culp, Euan Morton, Patricia Kilgarriff, Ilyana Kadushin, Byron Jennings";
  // "The Hunger Games" by Suzanne Collins, place 1: Carolyn McCormick, 11 h 11 min.
  assert.deepEqual(await accepted("hunger-games", HUNGER_GAMES), [
    "mam | The Hunger Games | Suzanne Collins | Tatiana Maslany | English | 10 h 36 min",
    "mam | The Hunger Games | Suzanne Collins | Carolyn McCormick | English | 11 h 11 min",
    "mam | The Hunger Games | Suzanne Collins | Carolyn McCormick | English | no length",
    "mam | The Hunger Games | Suzanne Collins | Tatiana Maslany | English | 10 h 35 min",
  ]);
  // "Dune" by Frank Herbert, place 1: Scott Brick and others, 21 h 2 min.
  assert.deepEqual(await accepted("dune", DUNE), [
    "mam | Dune | Frank Herbert | George Guidall | English | no length",
    `mam | Dune | Frank Herbert | ${cast}, Kent Broadhurst, David R Gordon | English | no length`,
    `mam | Dune | Frank Herbert | ${cast}, John Ahlin, Kent Broadhurst, Allan Burroughs, David R Gordon, Jamie Heinlein | English | no length`,
    "mam | Dune | Frank Herbert | Orlagh Cassidy, Scott Brick, Simon Vance, Euan Morton | English | no length",
    "prowlarr | Frank Herbert - Dune [read by Scott Brick, Orlagh Cassidy, Euan Morton, Simon Vance and cast, 2007] | - | - | - | no length",
  ]);
  // "Sapiens: A Brief History of Humankind" by Yuval Noah Harari: Derek Perkins, 15 h 17 min.
  assert.deepEqual(await accepted("sapiens", SAPIENS), [
    "mam | Sapiens: A Brief History Of Humankind | Yuval Noah Harari | Derek Perkins | English | no length",
    "mam | Sapiens: A Brief History of Humankind | Yuval Noah Harari | Derek Perkins | English | no length",
    "mam | Sapiens: A Brief History of Humankind | Yuval Noah Harari | Derek Perkins | English | 15 h 18 min",
  ]);
  // "The Stand" by Stephen King: Grover Gardner, 47 h 47 min.
  assert.deepEqual(await accepted("stand", STAND), [
    "abb | The Stand | Stephen King | - | English | no length",
    "abb | The Stand  | Stephen King | - | English | no length",
    "mam | The Stand | Stephen King | Grover Gardner | English | no length",
    "mam | The Stand | Stephen King | Garrick Hagon | English | no length",
    "mam | The Stand | Stephen King | Grover Gardner | English | 47 h 48 min",
  ]);
  // "Project Hail Mary" by Andy Weir: Ray Porter, 16 h 10 min.
  assert.deepEqual(await accepted("hail-mary", HAIL_MARY), [
    "abb | Project Hail Mary | Andy Weir | - | English | no length",
    "mam | Project Hail Mary | Andy Weir | Ray Porter | English | 16 h 11 min",
    "mam | Project Hail Mary | Andy Weir | Ray Porter | English | no length",
  ]);
  // "Mistborn: The Final Empire" by Brandon Sanderson, place 1: Michael Kramer, 24 h 39 min. Its listings are the
  // series, the acted edition and the other books; the one of book 1 alone names neither language nor edition.
  assert.deepEqual(await accepted("mistborn", MISTBORN), []);
  // The place and the series come from the book's catalogue entry.
  assert.deepEqual((await workAudioFacts(MISTBORN)).series, { name: "Mistborn", position: 1 });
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

for (const status of [200, 503]) test(`AudioBookBay challenge (${status}) rests across books while Prowlarr keeps searching, then the queue recovers`, async () => {
  const { abbReleaseSearch } = await import("../server/services.ts");
  let now = Date.now();
  const recovery = now + 300_000;
  setSeriesAcquisitionDeps({ now: () => now });
  let requests = 0;
  let other = 0;
  const prowlarr = audioDeps.prowlarrSearch;
  audioDeps.prowlarrSearch = (query) => {
    other++;
    return prowlarr(query);
  };
  audioDeps.abbSearch = abbReleaseSearch;
  const saved = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (!(input instanceof URL) || !input.searchParams.has("s")) return noLiveRequest(input);
    requests++;
    if (now < recovery) return new Response("<title>Just a moment...</title>", { status });
    return new Response(abbPost(english("exc-en", "Excession - Iain M. Banks")));
  };
  try {
    await add(admin, EXCESSION);
    await tickSeriesAcquisition();
    const audio = () => jobs(EXCESSION).find((job) => job.kind === "audio")!;
    assert.equal(requests, 1);
    assert.equal(other, 2);
    assert.equal(audio().status, "pending");
    assert.equal((await workOf(admin, EXCESSION)).searches?.audio?.reason, "AudioBookBay could not be reached.");
    assert.equal(audio().retryAt, now + 300_000);
    assert.notEqual(getWorkMediaState(ADMIN_ID, EXCESSION)?.holdReason, "empty_search");

    now += 299_999;
    prowlarrRows = [{ id: "dune-p", title: "Dune - Frank Herbert [ENG]", infoHash: hashOf("dune-p") }];
    await add(admin, DUNE);
    await tickSeriesAcquisition();
    assert.equal(requests, 1);
    assert.equal(other, 4);
    assert.equal(acquired[0]?.workId, DUNE);

    now++;
    await tickSeriesAcquisition();
    assert.equal(requests, 3);
    assert.equal(audio().status, "done");
    assert.equal(acquired[1]?.workId, EXCESSION);
  } finally {
    globalThis.fetch = saved;
  }
});

test("an ordinary AudioBookBay 503 still retries the query", async () => {
  const { abbReleaseSearch } = await import("../server/services.ts");
  audioDeps.abbSearch = abbReleaseSearch;
  const queries: string[] = [];
  globalThis.fetch = async (input) => {
    if (!(input instanceof URL) || !input.searchParams.has("s")) return noLiveRequest(input);
    queries.push(input.searchParams.get("s")!);
    return queries.length === 1 ? new Response("Temporary outage", { status: 503 }) : new Response("");
  };
  try {
    await add(admin, EXCESSION);
    await tickSeriesAcquisition();
    assert.deepEqual(queries, ["excession", "excession", "excession banks"]);
    assert.equal(getWorkMediaState(ADMIN_ID, EXCESSION)?.holdReason, "empty_search");
  } finally {
    globalThis.fetch = noLiveRequest;
  }
});

for (const failure of ["refused", "429", "429 with hash"]) test(`Prowlarr download ${failure} rests the source before alternate links or retries`, async () => {
  const { resolveProwlarrLink } = await import("../server/sources/prowlarr.ts");
  const config = { url: "https://prowlarr.test", key: "fake" };
  const title = "Excession - Iain M. Banks [ENG]";
  const infoHash = failure === "429 with hash" ? hashOf("known") : null;
  prowlarrRows = infoHash ? [{ id: "1", title, infoHash }] : [{ id: "1", title }, { id: "2", title }];
  audioDeps.prowlarrMagnetLink = (id, download) => resolveProwlarrLink(config, {
    title, infoHash, magnetUrl: `${config.url}/${id}/download`, downloadUrl: `${config.url}/3/download`,
  }, download);
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    if (!String(input).startsWith(config.url)) return noLiveRequest(input);
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === "/2/download") {
      // Both requests are in flight. A late generic failure must not start a fresh HTTP request.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return new Response("", { status: 500 });
    }
    if (failure === "refused") throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNREFUSED" }) });
    return new Response("", { status: 429 });
  };
  try {
    await add(admin, EXCESSION);
    await tickSeriesAcquisition();
    assert.deepEqual(calls, infoHash ? ["/1/download"] : ["/1/download", "/2/download"]);
    const audio = jobs(EXCESSION).find((job) => job.kind === "audio")!;
    if (infoHash) {
      assert.equal(audio.status, "done");
      assert.equal(magnetHash(acquired[0].magnet), infoHash);
    } else {
      assert.equal(audio.status, "pending");
      assert.equal(audio.error, "Prowlarr could not be reached.");
      assert.notEqual(getWorkMediaState(ADMIN_ID, EXCESSION)?.holdReason, "empty_search");
    }
    await add(admin, DUNE);
    await tickSeriesAcquisition();
    assert.equal(jobs(DUNE).find((job) => job.kind === "audio")?.error, "Prowlarr could not be reached.");
  } finally {
    globalThis.fetch = noLiveRequest;
  }
});

test("a challenge on a pack magnet page stops retries but keeps an in-flight success", async () => {
  const { AudioSourceRest } = await import("../server/audio-source-rest.ts");
  const { searchSeriesPackCandidates } = await import("../server/series-audio.ts");
  const { abbMagnet } = await import("../server/services.ts");
  const calls: string[] = [];
  const ids = ["blocked", "late", "usable"];
  const deps = new AudioSourceRest().forJob({
    ...audioDeps,
    abbSearch: async () => ({
      results: ids.map((id) => ({ id, title: "Test Saga Books 1-2" })), page: 1, nextPage: null,
    }),
    abbMagnetLink: abbMagnet,
  }, Date.now, 300_000);
  globalThis.fetch = async (input) => {
    const id = new URL(String(input)).pathname.split("/")[2];
    if (!ids.includes(id)) return noLiveRequest(input);
    calls.push(id);
    if (id === "blocked") return new Response("Just a moment", { status: 503 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    return id === "late" ? new Response("", { status: 500 }) : new Response(`Info Hash: ${hashOf(id)}`);
  };
  try {
    const packs = await searchSeriesPackCandidates("Test Saga", "Ada Author", [
      { title: "First", position: 1 }, { title: "Second", position: 2 },
    ], deps);
    assert.deepEqual(calls, ids);
    assert.equal(packs.find((pack) => pack.id === "usable")?.hash, hashOf("usable"));
    await assert.rejects(deps.abbMagnetLink("blocked"), /AudioBookBay could not be reached/);
    assert.deepEqual(calls, ids);
  } finally {
    globalThis.fetch = noLiveRequest;
  }
});
