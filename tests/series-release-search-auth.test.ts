// Every account may Get (#966): a second (non-admin) account searches for and picks a release of a book of its own
// saved series, and steers its own searches; a series it has not saved gives it nothing to act on, and nothing it
// does touches another account's searches or downloads. On AudiobookDB's text ids (#721 part b). The series comes
// from the recorded answers (tests/audiobookdb-fixture.ts); the release sources are fakes that count their calls,
// so nothing reaches AudioBookBay, Prowlarr or a provider.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-series-release-auth-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";
process.env.AUDIOBOOKDB_API_KEY = "env-key";
mkdirSync(process.env.MEDIA_ROOT, { recursive: true });

const originalFetch = globalThis.fetch;
// Any request the fixtures do not answer is a defect in the test.
const refuse: typeof fetch = async (input) => {
  throw new Error(`Unexpected external request: ${String(input instanceof Request ? input.url : input)}`);
};
globalThis.fetch = refuse;
const { createControl, fixtureFetch, seriesMember } = await import("./audiobookdb-fixture.ts");
const control = createControl();
const SERIES = "sr-test-saga";
const FIRST = "bk-first";
control.series.set(SERIES, {
  id: SERIES,
  name: "Test Saga",
  people: [{ name: "Ada Author", role: { name: "Author" } }],
  books: [seriesMember(FIRST, "First volume", "Ada Author", "1", 1, { releaseDate: "2020-01-01" })],
});
control.openLibrarySeries.set("test saga", []);
let now = Date.parse("2026-11-19T12:00:00Z");
const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
const abdb = await import("../server/audiobookdb.ts");
const ol = await import("../server/openlibrary.ts");
abdb.configureAudiobookDbForTests({ fetch: fixtureFetch(control, refuse), clock });
ol.configureOpenLibraryForTests({ fetch: fixtureFetch(control, refuse), clock });

const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const schema = await import("../server/schema.ts");
const { eq } = await import("drizzle-orm");
const { getWorkMediaState } = await import("../server/work-media-state.ts");
const { setSeriesReleaseSearchDeps, resetSeriesReleaseSearchDeps } = await import("../server/series-release-search.ts");
type SeriesReleaseSearchDeps = import("../server/series-release-search.ts").SeriesReleaseSearchDeps;
const calls: string[] = [];
const HASH = "c".repeat(40);
const MAGNET = `magnet:?xt=urn:btih:${HASH}&tr=https%3A%2F%2Ftracker.test%2Fannounce%2Fadmin-passkey`;
const release = { id: "abb-first", title: "First volume M4B", source: "abb" as const, format: "M4B" };
const indexed = { id: `prowlarr-${"0".repeat(32)}`, title: "First volume (indexer)", source: "prowlarr" as const, format: "MP3", url: "https://tracker.test/download/admin-passkey" };
setSeriesReleaseSearchDeps({
  abbReleaseSearch: (async () => {
    calls.push("abbReleaseSearch");
    return { results: [release], page: 1, nextPage: null };
  }) as unknown as SeriesReleaseSearchDeps["abbReleaseSearch"],
  prowlarrReleaseSearch: (async () => {
    calls.push("prowlarrReleaseSearch");
    return { results: [indexed], page: 1, nextPage: null };
  }) as unknown as SeriesReleaseSearchDeps["prowlarrReleaseSearch"],
  abbRelease: (async () => {
    calls.push("abbRelease");
    return { id: "abb-first", title: "First volume M4B", author: "Ada Author", language: "English", narrator: null, cover: "", url: "" };
  }) as unknown as SeriesReleaseSearchDeps["abbRelease"],
  abbMagnet: async () => {
    calls.push("abbMagnet");
    return MAGNET;
  },
  // The download as the real `acquire` leaves it: a row of the account's own, on its way in the local client.
  acquire: (async (magnet: string, metadata: { userId?: number; workId?: string; title?: string }) => {
    calls.push(`acquire:${metadata.userId}`);
    const at = Date.now();
    db.insert(schema.acquisitions)
      .values({ id: "acq-first", hash: HASH, magnet, backend: "local", remoteId: "client-17", title: metadata.title ?? "", author: "", cover: "", workId: metadata.workId ?? null, status: "downloading", progress: 0.25, error: null, bookId: null, createdAt: at, updatedAt: at })
      .run();
    db.insert(schema.userAcquisitions).values({ userId: metadata.userId ?? 1, acquisitionId: "acq-first" }).run();
    return db.select().from(schema.acquisitions).where(eq(schema.acquisitions.id, "acq-first")).get()!;
  }) as unknown as SeriesReleaseSearchDeps["acquire"],
});
// The series loop never ticks on its own here.
const app = await createApp({ background: { manual: ["series-acquisition"] } });

after(async () => {
  globalThis.fetch = originalFetch;
  resetSeriesReleaseSearchDeps();
  await app.close();
});

const login = async (username: string | undefined, password: string) => {
  const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
  assert.equal(r.statusCode, 200, r.body);
  return r.cookies[0].value;
};
const account = async (admin: string, username: string) => {
  const created = await app.inject({ method: "POST", url: "/api/users", cookies: { sonder_session: admin }, payload: { username, password: "password1" } });
  assert.equal(created.statusCode, 200, created.body);
  return { id: created.json().id as number, cookie: await login(username, "password1") };
};
const save = async (cookie: string) => {
  const saved = await app.inject({ method: "POST", url: "/api/series", cookies: { sonder_session: cookie }, payload: { id: SERIES, bookIds: [FIRST] } });
  assert.equal(saved.statusCode, 200, saved.body);
  return (saved.json() as { works: { id: string; workId: string }[] }).works.find((work) => work.id === FIRST)!.workId;
};
const pendingJob = (id: string, userId: number, workId: string) =>
  db.insert(schema.seriesAcquisitionJobs).values({ id, userId, seriesId: SERIES, bookId: FIRST, workId, kind: "ebook", status: "pending", error: null, updatedAt: Date.now() }).run();
const jobStatus = (id: string) => sqlite.prepare("SELECT status,error FROM series_acquisition_jobs WHERE id=?").get(id);

test("an account that is not the administrator searches, picks and steers for its own saved series only", async () => {
  const adminCookie = await login(undefined, "admin-password");
  const workId = await save(adminCookie);
  // Prowlarr is asked only when it is connected.
  assert.equal((await app.inject({ method: "PATCH", url: "/api/settings", cookies: { sonder_session: adminCookie }, payload: { prowlarrUrl: "http://prowlarr.test:9696", prowlarr: "prowlarr-key" } })).statusCode, 200);
  const searchUrl = `/api/series/${SERIES}/works/${FIRST}/releases/search?q=First`;
  // The administrator's own search, as before: each release with its address.
  const adminSearch = await app.inject({ url: searchUrl, cookies: { sonder_session: adminCookie } });
  assert.equal(adminSearch.statusCode, 200, adminSearch.body);
  assert.deepEqual((adminSearch.json().results as { id: string; url?: string }[]).map((row) => [row.id, row.url]), [[release.id, undefined], [indexed.id, indexed.url]]);

  // The reader saves the same series: its book and its searches are the reader's own.
  const reader = await account(adminCookie, "reader");
  assert.equal(await save(reader.cookie), workId, "the work is shared");
  calls.length = 0;
  const search = await app.inject({ url: searchUrl, cookies: { sonder_session: reader.cookie } });
  assert.equal(search.statusCode, 200, search.body);
  assert.deepEqual(calls, ["abbReleaseSearch", "prowlarrReleaseSearch"]);
  // A Prowlarr release's address is the administrator's: an indexer's link can carry his passkey.
  assert.deepEqual((search.json().results as { id: string; url?: string }[]).map((row) => [row.id, row.url]), [[release.id, undefined], [indexed.id, ""]]);
  assert.doesNotMatch(search.body, /admin-passkey/);

  // The reader picks a release: the download is the reader's, and its answer names no magnet link or client id.
  pendingJob("job-admin", 1, workId);
  pendingJob("job-reader", reader.id, workId);
  const select = await app.inject({
    method: "POST",
    url: `/api/series/${SERIES}/works/${FIRST}/releases/select`,
    cookies: { sonder_session: reader.cookie },
    payload: { source: "abb", id: "abb-first" },
  });
  assert.equal(select.statusCode, 200, select.body);
  assert.deepEqual(calls.slice(2), ["abbRelease", "abbMagnet", `acquire:${reader.id}`]);
  const picked = select.json().acquisition as Record<string, unknown>;
  assert.deepEqual({ id: picked.id, status: picked.status, progress: picked.progress, error: picked.error, workId: picked.workId }, { id: "acq-first", status: "downloading", progress: 0.25, error: null, workId });
  for (const field of ["magnet", "hash", "remoteId", "mamTorrentId", "seedPath"]) assert.equal(field in picked, false, field);
  assert.doesNotMatch(select.body, /admin-passkey|client-17|cccccccc/);
  assert.deepEqual(db.select().from(schema.userAcquisitions).all(), [{ userId: reader.id, acquisitionId: "acq-first" }]);
  assert.equal(getWorkMediaState(reader.id, workId)?.acquisitionId, "acq-first");
  // The administrator has the book in his library too, so the download shows there as on its way, marked as another
  // account's (#968); the download stays the reader's.
  assert.equal(getWorkMediaState(1, workId)?.acquisitionId, "acq-first");
  const adminWork = await app.inject({ url: `/api/works/${workId}`, cookies: { sonder_session: adminCookie } });
  assert.deepEqual(adminWork.json().mediaState?.acquisition, { id: "acq-first", status: "downloading", progress: 0.25, error: null, shared: true });
  assert.doesNotMatch(adminWork.body, /admin-passkey|client-17|cccccccc/);
  // The reader's own page reads the download's status and progress.
  const readerWork = await app.inject({ url: `/api/works/${workId}`, cookies: { sonder_session: reader.cookie } });
  assert.deepEqual(readerWork.json().mediaState?.acquisition, { id: "acq-first", status: "downloading", progress: 0.25, error: null });

  // The book's searches, and Stop searching: the reader's own. The administrator's waiting search is left alone.
  const detail = await app.inject({ url: `/api/series/${SERIES}/works/${FIRST}/acquisition`, cookies: { sonder_session: reader.cookie } });
  assert.equal(detail.statusCode, 200, detail.body);
  assert.equal(detail.json().workId, workId);
  const stop = await app.inject({ method: "POST", url: `/api/series/${SERIES}/queue/stop`, cookies: { sonder_session: reader.cookie } });
  assert.equal(stop.statusCode, 200, stop.body);
  assert.equal(stop.json().stopped, 1);
  assert.deepEqual(jobStatus("job-reader"), { status: "failed", error: "stopped" });
  assert.deepEqual(jobStatus("job-admin"), { status: "pending", error: null });

  // An account that has not saved the series has no book of it: every route answers as for an unknown book, no
  // source is asked, and Stop stops nothing.
  const stranger = await account(adminCookie, "stranger");
  calls.length = 0;
  const book = `/api/series/${SERIES}/works/${FIRST}`;
  for (const [method, url, payload] of [
    ["GET", `${book}/releases/search?q=First`, undefined],
    ["POST", `${book}/releases/select`, { source: "abb", id: "abb-first", replaceActive: true, confirmExistingAudio: true }],
    ["GET", `${book}/acquisition`, undefined],
    ["POST", `${book}/acquisition/now`, {}],
    ["POST", `${book}/acquisition/again`, {}],
    ["POST", `${book}/acquisition/skip`, {}],
    ["POST", `${book}/acquisition/choose`, { source: "abb", id: "abb-first" }],
    ["POST", `${book}/acquisition/retry`, { kind: "audio" }],
    // An older client's numeric ids.
    ["GET", "/api/series/31/works/201/releases/search?q=First", undefined],
  ] as const) {
    const answer = await app.inject({ method, url, cookies: { sonder_session: stranger.cookie }, ...(payload ? { payload } : {}) });
    assert.equal(answer.statusCode, 400, `${method} ${url}: ${answer.body}`);
    assert.match(answer.body, /This series work could not be found/, `${method} ${url}`);
    assert.doesNotMatch(answer.body, /acq-first|First volume M4B/);
  }
  const strangerStop = await app.inject({ method: "POST", url: `/api/series/${SERIES}/queue/stop`, cookies: { sonder_session: stranger.cookie } });
  assert.equal(strangerStop.json().stopped, 0);
  assert.deepEqual(calls, []);
  assert.deepEqual(jobStatus("job-admin"), { status: "pending", error: null });
  assert.deepEqual(db.select().from(schema.userAcquisitions).all(), [{ userId: reader.id, acquisitionId: "acq-first" }]);
  assert.equal(db.select().from(schema.acquisitions).all().length, 1);
});
