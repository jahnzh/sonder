// Series packs end to end on the server (ADR 0027, #899): the queue takes a pack that covers two or more waiting
// books over their own searches (never a book that has audio, never a book the pack does not cover), each book gets
// its own recording of only its files, a book the split is not sure of waits for the owner's choice, a book wanted
// later shares the pack without a second download, the Get sheet's describe names the pack's books, and removing a
// book keeps the pack's files while another book uses them. TorBox is a fixture that has every torrent cached; the
// local pack's files are real WAV files under MEDIA_ROOT. No live request is made.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-series-pack-acquisition-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
delete process.env.APP_PASSWORD;

const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { and, eq } = await import("drizzle-orm");
const { encrypt } = await import("../server/security.ts");
const { enqueueSeriesAcquisition, tickSeriesAcquisition, setSeriesAcquisitionDeps, resetSeriesAcquisitionDeps } = await import(
  "../server/series-acquisition.ts"
);
const { getWorkMediaState } = await import("../server/work-media-state.ts");
const { packCovering, packEditionId, recordPack, importPack } = await import("../server/acquisition-packs.ts");
const { purgeEditionForTests, removeSavedSeries } = await import("../server/series-removal.ts");
const { describePack, packRequestFor } = await import("../server/series-pack-step.ts");
const { acquireReplacing } = await import("../server/acquisitions.ts");
const { completedDir } = await import("../server/storage.ts");

const app = await createApp({ background: { manual: true } });

const SERIES = "sr-pack-saga";
const PACK_HASH = "a".repeat(40);
const FIFTH_HASH = "b".repeat(40);
const magnet = (hash: string, name: string) => `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`;
const TITLES = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
const work = (n: number) => `w-pack-${n}`;

// TorBox: every torrent cached; the pack holds books 1 to 3 by folder, book 4 under a name the split cannot read.
const created: string[] = [];
const torrents = new Map<number, string>();
const TORBOX_FILES: Record<string, { id: number; name: string }[]> = {
  [PACK_HASH]: [
    { id: 10, name: "Pack Saga 1-4/Book 1 - Alpha/01.mp3" },
    { id: 11, name: "Pack Saga 1-4/Book 1 - Alpha/02.mp3" },
    { id: 20, name: "Pack Saga 1-4/Book 2 - Beta/beta.m4b" },
    { id: 30, name: "Pack Saga 1-4/Book 3 - Gamma/gamma.m4b" },
    { id: 40, name: "Pack Saga 1-4/Extras/fourth.m4b" },
    { id: 50, name: "Pack Saga 1-4/cover.jpg" },
  ],
  [FIFTH_HASH]: [{ id: 1, name: "Epsilon/epsilon.m4b" }],
  ["e".repeat(40)]: [
    { id: 1, name: "Get Saga Books 1-3/Get Saga 01.m4b" },
    { id: 2, name: "Get Saga Books 1-3/Get Saga 02.m4b" },
    { id: 3, name: "Get Saga Books 1-3/Get Saga 03.m4b" },
  ],
};
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname !== "api.torbox.app") throw new Error(`Unexpected external request: ${url}`);
  let data: unknown;
  if (url.pathname.endsWith("checkcached")) data = [{ hash: url.searchParams.get("hash") }];
  else if (url.pathname.endsWith("createtorrent")) {
    const hash = /btih:([a-f0-9]{40})/.exec(String((init?.body as FormData).get("magnet")))![1];
    created.push(hash);
    const id = 100 + torrents.size;
    torrents.set(id, hash);
    data = { torrent_id: id };
  } else if (url.pathname.endsWith("mylist")) data = { download_present: true, files: TORBOX_FILES[torrents.get(Number(url.searchParams.get("id")))!] };
  else throw new Error(`Unexpected TorBox request: ${url}`);
  return Response.json({ success: true, data });
};
db.insert(s.settings).values({ key: "torbox", value: encrypt("pack-key") }).run();

const searched: string[] = [];
const seriesAudioDeps = {
  abbSearch: async (q: string) => {
    searched.push(q);
    return {
      results: [
        { id: "saga-pack", title: "Pack Saga Books 1-4 [M4B]", format: "M4B", language: "English" },
        { id: "saga-pack-fr", title: "Pack Saga Livres 1-4", format: "M4B", language: "French" },
        { id: "saga-5", title: "Pack Saga Book 5 Epsilon", format: "M4B", language: "English", narrator: "Reader" },
      ],
      page: 1,
      nextPage: null,
    };
  },
  prowlarrSearch: async () => ({ results: [], page: 1, nextPage: null }),
  abbMagnetLink: async (id: string) => (id === "saga-5" ? magnet(FIFTH_HASH, "Fifth") : id === "saga-pack-fr" ? magnet("c".repeat(40), "FR") : magnet(PACK_HASH, "Pack")),
  prowlarrMagnetLink: async () => "",
  cachedHashes: async (hashes: string[]) => new Set(hashes),
  log: () => {},
};

function seedSeries(series: string, name: string, count: number, prefix: (n: number) => string) {
  sqlite.prepare("INSERT INTO series_catalogue(id,name,author,book_count) VALUES(?,?,?,?)").run(series, name, "Ada Author", count);
  sqlite.prepare("INSERT INTO user_saved_series(user_id,series_id,saved_at) VALUES(1,?,?)").run(series, Date.now());
  for (let n = 1; n <= count; n++) {
    db.insert(s.works).values({ id: prefix(n), title: TITLES[n - 1], author: "Ada Author", description: "", genre: "", year: 2020 }).run();
    sqlite
      .prepare("INSERT INTO series_catalogue_works(series_id,book_id,work_id,title,position,cover,unreleased,language) VALUES(?,?,?,?,?,?,0,'English')")
      .run(series, `${series}-bk-${n}`, prefix(n), TITLES[n - 1], n, `https://covers.test/${n}.jpg`);
    sqlite.prepare("INSERT INTO user_saved_series_works(user_id,series_id,book_id,work_id,introduced) VALUES(1,?,?,?,1)").run(series, `${series}-bk-${n}`, prefix(n));
  }
}
seedSeries(SERIES, "Pack Saga", 5, work);

/** Book 2 already has its own audio: the pack must not replace it. */
function giveOwnAudio(workId: string) {
  db.insert(s.editions).values({ id: "own-beta", workId, cover: "", narrator: "N", rating: 0, sourceLabel: "Local" }).run();
  db.insert(s.recordings).values({ id: "rec-own-beta", editionId: "own-beta" }).run();
  db.insert(s.tracks).values({ id: "t-own-beta", recordingId: "rec-own-beta", title: "c", index: 0, duration: 1, source: "/dev/null", sourceType: "local" }).run();
}
giveOwnAudio(work(2));

beforeEach(() => {
  resetSeriesAcquisitionDeps();
  setSeriesAcquisitionDeps({ seriesAudioDeps, canAcquireMedia: () => true });
});

after(async () => {
  globalThis.fetch = original;
  resetSeriesAcquisitionDeps();
  await app.close();
  sqlite.close();
});

const acquisitionOf = (hash: string) => db.select().from(s.acquisitions).where(eq(s.acquisitions.hash, hash)).get();
const packRow = (acquisitionId: string, workId: string) =>
  db.select().from(s.acquisitionWorks).where(and(eq(s.acquisitionWorks.acquisitionId, acquisitionId), eq(s.acquisitionWorks.workId, workId))).get();
function tracksOf(editionId: string) {
  return db
    .select()
    .from(s.tracks)
    .where(eq(s.tracks.recordingId, `recording-${editionId}`))
    .all()
    .sort((a, b) => a.index - b.index);
}
const fileIds = (editionId: string) => tracksOf(editionId).map((track) => (JSON.parse(track.source) as { fileId: number }).fileId);
const jobOf = (workId: string) =>
  db.select().from(s.seriesAcquisitionJobs).where(and(eq(s.seriesAcquisitionJobs.workId, workId), eq(s.seriesAcquisitionJobs.kind, "audio"))).get();

test("the queue takes one pack for the waiting books it covers; each gets its own recording of only its files", async () => {
  enqueueSeriesAcquisition(
    1,
    SERIES,
    [1, 2, 3, 4, 5].map((n) => ({ bookId: `${SERIES}-bk-${n}`, workId: work(n), unreleased: false })),
    { searchAudio: true },
  );
  await tickSeriesAcquisition();

  // One download for the pack (the French one never), one for the book it does not cover.
  assert.deepEqual(created.sort(), [PACK_HASH, FIFTH_HASH].sort());
  const pack = acquisitionOf(PACK_HASH)!;
  assert.equal(pack.status, "ready", pack.error ?? "");
  assert.equal(pack.title, "Pack Saga Books 1-4 [M4B]");
  // Book 2 had audio: it is not in the pack, and its own recording stays.
  const rows = db.select().from(s.acquisitionWorks).where(eq(s.acquisitionWorks.acquisitionId, pack.id)).all();
  assert.deepEqual(rows.map((row) => row.workId).sort(), [work(1), work(3), work(4)]);
  assert.ok(db.select().from(s.editions).where(eq(s.editions.id, "own-beta")).get());

  // Each book: its own edition and recording, holding only its files, in order; never the cover or another book's.
  assert.deepEqual(fileIds(packEditionId(pack, work(1))), [10, 11]);
  assert.deepEqual(fileIds(packEditionId(pack, work(3))), [30]);
  assert.equal(packRow(pack.id, work(1))?.status, "ready");
  assert.equal(db.select().from(s.editions).where(eq(s.editions.id, packEditionId(pack, work(3)))).get()?.cover, "https://covers.test/3.jpg");
  assert.equal(getWorkMediaState(1, work(1))?.state, "available");
  assert.equal(getWorkMediaState(1, work(3))?.state, "available");
  // Book 4's files could not be told: no recording, waiting for the owner's choice.
  assert.equal(packRow(pack.id, work(4))?.status, "choose");
  assert.equal(getWorkMediaState(1, work(4))?.state, "missing");
  // The pack's other books needed no search of their own; book 5 had its own.
  assert.equal(jobOf(work(3))?.status, "done");
  assert.equal(jobOf(work(4))?.status, "done");
  assert.equal(getWorkMediaState(1, work(5))?.state, "available");
  assert.equal(acquisitionOf(FIFTH_HASH)?.workId, work(5));
  // Each book's recording is in the library.
  for (const n of [1, 3]) assert.ok(db.select().from(s.userLibrary).where(eq(s.userLibrary.bookId, packEditionId(pack, work(n)))).get());
});

test("a pack on its way shows each of its books as queued", () => {
  const pack = acquisitionOf(PACK_HASH)!;
  db.update(s.acquisitions).set({ status: "downloading" }).where(eq(s.acquisitions.id, pack.id)).run();
  try {
    assert.equal(getWorkMediaState(1, work(4))?.state, "queued");
    assert.equal(getWorkMediaState(1, work(4))?.acquisitionId, pack.id);
  } finally {
    db.update(s.acquisitions).set({ status: "ready" }).where(eq(s.acquisitions.id, pack.id)).run();
  }
});

test("the owner chooses the files of a book the split was not sure of", async () => {
  const pack = acquisitionOf(PACK_HASH)!;
  const listed = await app.inject({ method: "GET", url: `/api/works/${work(4)}/pack` });
  assert.equal(listed.statusCode, 200, listed.body);
  const [choice] = listed.json().choices as { acquisitionId: string; title: string; units: { key: string; label: string; files: number; position: number | null }[] }[];
  assert.equal(choice.acquisitionId, pack.id);
  assert.deepEqual(choice.units.map((unit) => [unit.label, unit.position]), [["Book 1 - Alpha", 1], ["Book 2 - Beta", 2], ["Book 3 - Gamma", 3], ["Extras", null]]);
  const extras = choice.units.find((unit) => unit.label === "Extras")!;

  const refused = await app.inject({ method: "POST", url: `/api/works/${work(4)}/pack`, payload: { acquisitionId: pack.id, units: ["Nope/"] } });
  assert.equal(refused.statusCode, 400, refused.body);
  const chosen = await app.inject({ method: "POST", url: `/api/works/${work(4)}/pack`, payload: { acquisitionId: pack.id, units: [extras.key] } });
  assert.equal(chosen.statusCode, 200, chosen.body);
  assert.equal(chosen.json().mediaState.state, "available");
  assert.deepEqual(fileIds(packEditionId(pack, work(4))), [40]);
  // Chosen once: the pack no longer waits for it.
  assert.deepEqual((await app.inject({ method: "GET", url: `/api/works/${work(4)}/pack` })).json().choices, []);
  const again = await app.inject({ method: "POST", url: `/api/works/${work(4)}/pack`, payload: { acquisitionId: pack.id, units: [extras.key] } });
  assert.equal(again.statusCode, 409, again.body);
});

test("a book wanted later shares the pack already downloaded: no second download, no search", async () => {
  purgeEditionForTests("own-beta");
  const before = created.length;
  const searches = searched.length;
  // The series saved again asks for its audio again.
  sqlite.prepare("UPDATE series_acquisition_jobs SET status='pending', error=NULL WHERE work_id=? AND kind='audio'").run(work(2));
  await tickSeriesAcquisition();
  const pack = acquisitionOf(PACK_HASH)!;
  assert.equal(created.length, before);
  assert.equal(searched.length, searches);
  assert.equal(packRow(pack.id, work(2))?.status, "ready");
  assert.deepEqual(fileIds(packEditionId(pack, work(2))), [20]);
  assert.equal(getWorkMediaState(1, work(2))?.state, "available");
});

test("the Get sheet's describe names a pack's books and the ones it also gets", async () => {
  const response = await app.inject({
    method: "POST",
    url: `/api/works/${work(5)}/packs/describe`,
    payload: { titles: ["Pack Saga Books 3-5 [MP3]", "Pack Saga Books 1-4", "Something else"] },
  });
  assert.equal(response.statusCode, 200, response.body);
  const packs = response.json().packs;
  // "Books 1-4" does not hold book 5; another title is no pack.
  assert.deepEqual(Object.keys(packs), ["Pack Saga Books 3-5 [MP3]"]);
  const view = packs["Pack Saga Books 3-5 [MP3]"];
  assert.equal(view.from, 3);
  assert.equal(view.to, 5);
  assert.deepEqual(view.books.map((book: { position: number; hasAudio: boolean }) => [book.position, book.hasAudio]), [[3, true], [4, true], [5, true]]);
  // A book outside the user's saved series has no pack.
  assert.equal(describePack(1, "work-nobody", "Pack Saga Books 3-5"), null);
});

// A local pack: real WAV files under MEDIA_ROOT, imported as the download queue imports a finished torrent.
function wave() {
  const n = 800;
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  return b;
}

test("removing a book keeps the pack's files while another book uses them; the last book takes them all", async () => {
  const LOCAL = "sr-local-saga";
  const local = (n: number) => `w-local-${n}`;
  seedSeries(LOCAL, "Local Saga", 3, local);
  const names = ["Local Saga 1-3/Alpha/a1.wav", "Local Saga 1-3/Alpha/a2.wav", "Local Saga 1-3/Beta/b.wav", "Local Saga 1-3/Gamma/g.wav"];
  const files = names.map((name, index) => {
    const path = join(completedDir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, wave());
    return { key: String(index), name, path };
  });
  const id = "local-pack-acquisition";
  db.insert(s.acquisitions)
    .values({
      id,
      hash: "d".repeat(40),
      magnet: magnet("d".repeat(40), "Local"),
      backend: "local",
      remoteId: "d".repeat(40),
      title: "Local Saga 1-3",
      author: "Ada Author",
      cover: "",
      workId: local(1),
      status: "downloading",
      progress: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  db.insert(s.userAcquisitions).values({ userId: 1, acquisitionId: id }).run();
  recordPack(id, {
    seriesId: LOCAL,
    seriesName: "Local Saga",
    volumes: [1, 2, 3].map((n) => ({ position: n, title: TITLES[n - 1] })),
    works: [1, 2, 3].map((n) => ({ workId: local(n), position: n, title: TITLES[n - 1] })),
  });
  const job = db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get()!;
  assert.equal(await importPack(job, files), packEditionId(job, local(1)));
  assert.deepEqual(tracksOf(packEditionId(job, local(1))).map((track) => track.source), [files[0].path, files[1].path]);

  // Book 1 goes: its recording goes, its files stay (the pack serves books 2 and 3), the pack is not cancelled.
  const first = await removeSavedSeries(1, LOCAL, [`${LOCAL}-bk-1`]);
  assert.deepEqual(first.fileErrors, []);
  assert.equal(db.select().from(s.editions).where(eq(s.editions.id, packEditionId(job, local(1)))).get(), undefined);
  assert.ok(files.every((file) => existsSync(file.path)));
  const after1 = db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get()!;
  assert.notEqual(after1.status, "error");
  // The acquisition's own book is now another of the pack's.
  assert.notEqual(after1.workId, local(1));
  assert.ok(db.select().from(s.userAcquisitions).where(eq(s.userAcquisitions.acquisitionId, id)).get());
  // Book 2 still plays from its own files.
  assert.equal(getWorkMediaState(1, local(2))?.state, "available");

  // Books 2 and 3 go together: they were the last, so every audio file of the pack goes, book 1's too.
  seedSavedAgain(LOCAL, local);
  const rest = await removeSavedSeries(1, LOCAL, [`${LOCAL}-bk-2`, `${LOCAL}-bk-3`]);
  assert.deepEqual(rest.fileErrors, []);
  assert.ok(files.every((file) => !existsSync(file.path)), "no file of the pack is left");
  assert.equal(db.select().from(s.acquisitionPacks).where(eq(s.acquisitionPacks.acquisitionId, id)).get(), undefined);
});

/** The first removal removes the saved series; the second removes the other books of it, saved again. */
function seedSavedAgain(series: string, prefix: (n: number) => string) {
  sqlite.prepare("INSERT OR IGNORE INTO user_saved_series(user_id,series_id,saved_at) VALUES(1,?,?)").run(series, Date.now());
  for (const n of [2, 3])
    sqlite.prepare("INSERT OR IGNORE INTO user_saved_series_works(user_id,series_id,book_id,work_id,introduced) VALUES(1,?,?,?,1)").run(series, `${series}-bk-${n}`, prefix(n));
}

test("Get with a pack for a book also gets the series' other books it holds that have no audio", async () => {
  const GET = "sr-get-saga";
  const get = (n: number) => `w-get-${n}`;
  seedSeries(GET, "Get Saga", 3, get);
  // Book 3 has audio already: the pack does not get it again.
  db.insert(s.editions).values({ id: "own-gamma", workId: get(3), cover: "", narrator: "N", rating: 0, sourceLabel: "Local" }).run();
  db.insert(s.recordings).values({ id: "rec-own-gamma", editionId: "own-gamma" }).run();
  db.insert(s.tracks).values({ id: "t-own-gamma", recordingId: "rec-own-gamma", title: "c", index: 0, duration: 1, source: "/dev/null", sourceType: "local" }).run();
  const title = "Get Saga Books 1-3 [M4B]";
  const pack = packRequestFor(1, get(2), title)!;
  assert.deepEqual(pack.works.map((book) => book.workId), [get(1), get(2)]);
  assert.deepEqual(describePack(1, get(2), title)?.view.books.map((book) => [book.position, book.gets]), [[1, true], [2, true], [3, false]]);
  const job = await acquireReplacing(magnet("e".repeat(40), title), { workId: get(2), title, pack, userId: 1 });
  assert.equal(job.status, "ready", job.error ?? "");
  // Book 2 was asked for, book 1 came with it: each its own recording of its own file.
  assert.deepEqual(fileIds(packEditionId(job, get(2))), [2]);
  assert.deepEqual(fileIds(packEditionId(job, get(1))), [1]);
  assert.equal(packRow(job.id, get(3)), undefined);
  assert.equal(getWorkMediaState(1, get(1))?.state, "available");
});

test("replacing a pack on its way from one book's Get sheet lets only that book go; the others keep the download", async () => {
  const { replacePreviousAcquisition } = await import("../server/acquisitions.ts");
  const REPLACE = "sr-replace-saga";
  const book = (n: number) => `w-replace-${n}`;
  seedSeries(REPLACE, "Replace Saga", 2, book);
  const id = "replace-pack-acquisition";
  db.insert(s.acquisitions)
    .values({ id, hash: "9".repeat(40), magnet: magnet("9".repeat(40), "Replace"), backend: "local", remoteId: "9".repeat(40), title: "Replace Saga 1-2", author: "Ada Author", cover: "", workId: book(1), status: "downloading", progress: 0.4, createdAt: Date.now(), updatedAt: Date.now() })
    .run();
  db.insert(s.userAcquisitions).values({ userId: 1, acquisitionId: id }).run();
  recordPack(id, { seriesId: REPLACE, seriesName: "Replace Saga", volumes: [1, 2].map((n) => ({ position: n, title: TITLES[n - 1] })), works: [1, 2].map((n) => ({ workId: book(n), position: n, title: TITLES[n - 1] })) });
  assert.equal(getWorkMediaState(1, book(1))?.state, "queued");
  const result = await replacePreviousAcquisition(1, id, magnet("8".repeat(40), "Another"), book(1));
  assert.deepEqual(result, { action: "detached_shared" });
  const pack = db.select().from(s.acquisitions).where(eq(s.acquisitions.id, id)).get()!;
  assert.equal(pack.status, "downloading");
  assert.equal(pack.workId, book(2));
  assert.equal(packRow(id, book(1)), undefined);
  assert.equal(getWorkMediaState(1, book(2))?.state, "queued");
  assert.notEqual(getWorkMediaState(1, book(1))?.state, "queued");
});

test("the queue skips a shared English pack and searches the selected German book even at the same number", async () => {
  const id = "sr-expanse";
  const german = "w-leviathan-de";
  seedSeries(id, "The Expanse", 2, (n) => `expanse-${n}`);
  sqlite.prepare("UPDATE series_catalogue_works SET title='Leviathan Wakes',book_id='bk-leviathan' WHERE series_id=? AND position=1").run(id);
  sqlite.prepare("UPDATE user_saved_series_works SET book_id='bk-leviathan' WHERE series_id=? AND work_id='expanse-1'").run(id);
  sqlite.prepare("UPDATE user_saved_series SET language='de' WHERE series_id=?").run(id);
  db.insert(s.works).values({ id: german, title: "Leviathan erwacht", author: "Ada Author", description: "", genre: "", year: 2020 }).run();
  sqlite.prepare("INSERT INTO series_catalogue_works(series_id,book_id,work_id,title,position,unreleased,language) VALUES(?,'bk-leviathan-de',?,'Leviathan erwacht',1,0,'de')").run(id, german);
  sqlite.prepare("INSERT INTO user_saved_series_works(user_id,series_id,book_id,work_id,introduced) VALUES(1,?,'bk-leviathan-de',?,1)").run(id, german);
  const hash = "6".repeat(40);
  const pack = "english-expanse";
  db.insert(s.acquisitions).values({
    id: pack, hash, magnet: magnet(hash, "Expanse"), backend: "local", title: "The Expanse Books 1-2",
    language: "English", author: "Ada Author", cover: "", workId: "expanse-2", status: "downloading", progress: 0, createdAt: Date.now(), updatedAt: Date.now(),
  }).run();
  recordPack(pack, {
    seriesId: id, seriesName: "The Expanse",
    volumes: [{ position: 1, title: "Leviathan Wakes" }, { position: 2, title: "Beta" }],
    works: [{ workId: "expanse-2", position: 2, title: "Beta" }],
  });

  const sameTitle = { position: 1, title: "Leviathan Wakes", bookId: "bk-leviathan-de", language: "de" };
  assert.equal(packCovering(id, sameTitle, true), null, "even an identical title cannot override the pack language");
  assert.equal(packCovering(id, { ...sameTitle, language: "en" }, false), null, "the legacy pack cannot resolve duplicate numbers");
  db.update(s.acquisitions).set({ language: null }).where(eq(s.acquisitions.id, pack)).run();
  assert.equal(packCovering(id, { ...sameTitle, language: "en" }, true), null, "an unnamed pack cannot prove its language");
  db.update(s.acquisitions).set({ language: "English" }).where(eq(s.acquisitions.id, pack)).run();
  const queries: string[] = [];
  const got: string[] = [];
  setSeriesAcquisitionDeps({
    canAcquireMedia: () => true,
    seriesAudioDeps: {
      ...seriesAudioDeps,
      abbSearch: async (query) => {
        queries.push(query);
        return { page: 1, nextPage: null, results: [
          { id: "wrong", title: "Leviathan Wakes", language: "German" },
          { id: "ambiguous", title: "The Expanse Book 1", language: "German" },
          { id: "english", title: "Leviathan erwacht", language: "English" },
          { id: "right", title: "Leviathan erwacht", language: "German" },
        ] };
      },
      abbMagnetLink: async (source) => magnet(({ wrong: "1", ambiguous: "2", english: "3", right: "4" }[source] ?? "5").repeat(40), source),
    },
    acquire: async (link) => {
      got.push(link);
      return { ...acquisitionOf(hash)!, id: "selected-release", workId: german, magnet: link };
    },
  });
  enqueueSeriesAcquisition(1, id, [{ bookId: "bk-leviathan-de", workId: german, unreleased: false }], { searchAudio: true });
  await tickSeriesAcquisition();
  assert.equal(packRow(pack, german), undefined);
  assert.equal(queries[0], "Leviathan erwacht");
  assert.equal(queries.some((query) => query.includes("Leviathan Wakes")), false);
  assert.equal(got.length, 1);
  assert.match(got[0], /4444444444/);
});

test("a refused rediscovered pack falls back to both individual searches while a verified title tag can join", async () => {
  const { acquire } = await import("../server/acquisitions.ts");
  const { readSeriesChoice } = await import("../server/series-queue-store.ts");
  for (const [name, language, tag, stored, digit, served] of [
    ["Unknown", "en", "", null, "f", false],
    ["Tagged", "de", " [DE]", null, "2", true],
    ["Conflict", "de", " [DE]", "English", "3", false],
    ["Alternative", "de", " [DE]", "English", "4", false],
    ["Refused", "de", " [DE]", "English", "5", false],
  ] as const) {
    const seriesId = `sr-${name}`;
    const seriesName = `${name} Saga`;
    const title = `${seriesName} Books 1-3`;
    const workId = (n: number) => `${name}-book-${n}`;
    seedSeries(seriesId, seriesName, 3, workId);
    sqlite.prepare("UPDATE series_catalogue_works SET language=? WHERE series_id=?").run(language, seriesId);
    sqlite.prepare("UPDATE user_saved_series SET language=? WHERE series_id=?").run(language, seriesId);
    const hash = digit.repeat(40);
    const link = magnet(hash, name);
    const singleHash = "1".repeat(40);
    const single = magnet(singleHash, "Beta");
    const hasSingle = name === "Alternative" || name === "Refused";
    const id = `held-${name}`;
    db.insert(s.acquisitions).values({
      id, hash, magnet: link, backend: "local", title, author: "Ada Author", cover: "", workId: workId(1), language: stored,
      status: "downloading", progress: 0.5, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    db.insert(s.userAcquisitions).values({ userId: 1, acquisitionId: id }).run();
    recordPack(id, {
      seriesId, seriesName,
      volumes: [1, 2, 3].map((position) => ({ position, title: TITLES[position - 1], bookId: `${seriesId}-bk-${position}` })),
      works: [{ workId: workId(1), position: 1, title: TITLES[0] }],
    });
    const queries: string[] = [];
    const claims: string[] = [];
    setSeriesAcquisitionDeps({
      canAcquireMedia: () => true,
      acquire: async (magnet, metadata) => {
        claims.push(magnet);
        if (magnet === single) {
          if (name === "Refused") throw Object.assign(new Error("Already in use"), { statusCode: 409 });
          return { ...acquisitionOf(hash)!, id: "single", hash: singleHash, workId: workId(2), magnet };
        }
        return acquire(magnet, metadata);
      },
      seriesAudioDeps: {
        ...seriesAudioDeps,
        abbSearch: async (q) => {
          queries.push(q);
          // The same range is returned for the pack and individual queries. It cannot serve as book 2.
          const results = [{ id, title: `${seriesName} #2-3${tag}` }];
          if (hasSingle && q === "Beta") results.push({ id: "single", title: "Beta [DE]" });
          return { results, page: 1, nextPage: null };
        },
        abbMagnetLink: async (source) => source === "single" ? single : link,
      },
    });
    const before = db.select().from(s.acquisitions).all();
    enqueueSeriesAcquisition(1, seriesId, [2, 3].map((n) => ({ bookId: `${seriesId}-bk-${n}`, workId: workId(n), unreleased: false })), { searchAudio: true });
    await tickSeriesAcquisition();
    assert.deepEqual(claims, hasSingle ? [link, single] : [link], name);
    assert.deepEqual(db.select().from(s.acquisitions).all(), before);
    for (const n of [2, 3]) {
      assert.equal(queries.includes(TITLES[n - 1]), !served, name);
      assert.equal(!!packRow(id, workId(n)), served, name);
      const job = jobOf(workId(n))!;
      const chosen = served ? hash : name === "Alternative" && n === 2 ? singleHash : null;
      assert.equal(readSeriesChoice(job.id)?.chosen, chosen, name);
    }
  }
});

test("a new pack is assigned only to the matching waiting book IDs, leaving the other language alone", async () => {
  const id = "sr-dual";
  seedSeries(id, "Dual Saga", 2, (n) => `dual-en-${n}`);
  sqlite.prepare("UPDATE user_saved_series SET language='de' WHERE series_id=?").run(id);
  for (const position of [1, 2]) {
    const workId = `dual-de-${position}`;
    const title = position === 1 ? "Anfang" : "Ende";
    db.insert(s.works).values({ id: workId, title, author: "Ada Author", description: "", genre: "", year: 2020 }).run();
    sqlite.prepare("INSERT INTO series_catalogue_works(series_id,book_id,work_id,title,position,unreleased,language) VALUES(?,?,?,?,?,0,'de')")
      .run(id, workId, workId, title, position);
    sqlite.prepare("INSERT INTO user_saved_series_works(user_id,series_id,book_id,work_id,introduced) VALUES(1,?,?,?,1)").run(id, workId, workId);
  }
  for (const [bookId, workId] of [["dual-de-1", "dual-de-1"], ["dual-de-2", "dual-de-2"], ["sr-dual-bk-1", "dual-en-1"]])
    db.insert(s.seriesAcquisitionJobs)
      .values({ id: workId, userId: 1, seriesId: id, bookId, workId, kind: "audio", status: "pending", updatedAt: Date.now() }).run();
  const { seriesPackStep } = await import("../server/series-pack-step.ts");
  const requests: Parameters<typeof recordPack>[1][] = [];
  await seriesPackStep(
    { userId: 1, seriesId: id, seriesName: "Dual Saga", author: "Ada Author", jobId: "dual-de-1", bookId: "dual-de-1", workId: "dual-de-1", position: 1, title: "Anfang" },
    async (_link, metadata) => {
      if (metadata?.language === "German" && metadata.pack) requests.push(metadata.pack);
      return acquisitionOf(PACK_HASH)!;
    },
    {
      ...seriesAudioDeps,
      abbSearch: async () => ({ results: [
        { id: "en", title: "Dual Saga Books 1-2", language: "English" },
        { id: "ambiguous", title: "Dual Saga Books 1-2" },
        { id: "de", title: "Dual Saga Books 1-2", language: "German" },
      ], page: 1, nextPage: null }),
      abbMagnetLink: async (source) => magnet((source === "de" ? "1" : source === "en" ? "2" : "3").repeat(40), source),
    },
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].volumes.map(({ bookId, language }) => [bookId, language]), [["dual-de-1", "de"], ["dual-de-2", "de"]]);
  assert.deepEqual(requests[0].works.map(({ workId }) => workId).sort(), ["dual-de-1", "dual-de-2"]);
  assert.equal(jobOf("dual-en-1")?.status, "pending");
});

test("a pack that is a torrent imported whole before, as one book's, does not end the other books' searches", async () => {
  const { seriesPackStep } = await import("../server/series-pack-step.ts");
  const WHOLE = "sr-whole-saga";
  const book = (n: number) => `w-whole-${n}`;
  seedSeries(WHOLE, "Whole Saga", 3, book);
  const hash = "7".repeat(40);
  db.insert(s.acquisitions)
    .values({ id: "whole-acquisition", hash, magnet: magnet(hash, "Whole"), backend: "torbox", remoteId: "70", title: "Whole Saga Books 1-3", author: "Ada Author", cover: "", workId: book(1), status: "ready", progress: 1, createdAt: Date.now(), updatedAt: Date.now() })
    .run();
  for (const n of [2, 3])
    db.insert(s.seriesAcquisitionJobs)
      .values({ id: `whole-job-${n}`, userId: 1, seriesId: WHOLE, bookId: `${WHOLE}-bk-${n}`, workId: book(n), kind: "audio", status: n === 2 ? "searching" : "pending", updatedAt: Date.now() })
      .run();
  const { acquire } = await import("../server/acquisitions.ts");
  const served = await seriesPackStep(
    { userId: 1, seriesId: WHOLE, seriesName: "Whole Saga", author: "Ada Author", jobId: "whole-job-2", bookId: `${WHOLE}-bk-2`, workId: book(2), position: 2, title: TITLES[1] },
    acquire,
    {
      ...seriesAudioDeps,
      abbSearch: async () => ({ results: [{ id: "whole", title: "Whole Saga Books 1-3", language: "English" }], page: 1, nextPage: null }),
      abbMagnetLink: async () => magnet(hash, "Whole"),
    },
  );
  assert.equal(served, false);
  assert.equal(jobOf(book(3))?.status, "pending");
  assert.equal(db.select().from(s.acquisitionPacks).where(eq(s.acquisitionPacks.acquisitionId, "whole-acquisition")).get(), undefined);
});

test("Get on a pack for a book it made already puts that book back in the library", async () => {
  const pack = acquisitionOf(PACK_HASH)!;
  const edition = packEditionId(pack, work(1));
  db.delete(s.userLibrary).where(eq(s.userLibrary.bookId, edition)).run();
  db.insert(s.userHiddenLibrary).values({ userId: 1, bookId: edition }).run();
  const pack1 = packRequestFor(1, work(1), "Pack Saga Books 1-4 [M4B]")!;
  await acquireReplacing(magnet(PACK_HASH, "Pack"), { workId: work(1), title: "Pack Saga Books 1-4 [M4B]", pack: pack1, userId: 1 });
  assert.ok(db.select().from(s.userLibrary).where(eq(s.userLibrary.bookId, edition)).get());
  assert.equal(db.select().from(s.userHiddenLibrary).where(eq(s.userHiddenLibrary.bookId, edition)).get(), undefined);
});

test("manual Get uses release language, never the preference as evidence, and rejects incompatible metadata", () => {
  const id = "sr-manual";
  seedSeries(id, "Manual Saga", 2, (n) => `manual-${n}`);
  sqlite.prepare("UPDATE user_saved_series SET language='en' WHERE series_id=?").run(id);
  const title = "Manual Saga Books 1-2";
  assert.throws(() => packRequestFor(1, "manual-1", title, "German"), { statusCode: 409 });
  assert.throws(() => packRequestFor(1, "manual-1", title, "German, English"), { statusCode: 409 });
  assert.throws(() => packRequestFor(1, "manual-1", title + " [DE]"), { statusCode: 409 });
  assert.deepEqual(packRequestFor(1, "manual-1", title).volumes.map((row) => row.language), [undefined, undefined]);
  assert.deepEqual(packRequestFor(1, "manual-1", title, "English").volumes.map((row) => row.language), ["en", "en"]);
});

test("a conflicting pack join or retry changes no download, account or pack rows", async () => {
  const id = "sr-atomic";
  seedSeries(id, "Atomic Saga", 2, (n) => `atomic-${n}`);
  db.insert(s.users).values({ id: 82, username: "other-reader", role: "user", createdAt: Date.now() }).run();
  const hash = "0".repeat(40);
  const title = "Atomic Saga Books 1-2";
  const link = magnet(hash, title);
  const pack = packRequestFor(1, "atomic-1", title, "English");
  db.insert(s.acquisitions).values({
    id, hash, magnet: link, backend: "local", title, author: "Ada Author", cover: "", workId: "atomic-1", language: "English",
    status: "downloading", progress: 0.6, createdAt: Date.now(), updatedAt: Date.now(),
  }).run();
  db.insert(s.userAcquisitions).values({ userId: 1, acquisitionId: id }).run();
  recordPack(id, pack);
  const wrong = { ...pack, volumes: pack.volumes.map((volume) => ({ ...volume, bookId: volume.bookId + "-other" })) };
  const snapshot = () => [
    acquisitionOf(hash),
    sqlite.prepare("SELECT * FROM user_acquisitions WHERE acquisition_id=?").all(id),
    sqlite.prepare("SELECT * FROM acquisition_packs WHERE acquisition_id=?").all(id),
    sqlite.prepare("SELECT * FROM acquisition_works WHERE acquisition_id=?").all(id),
  ];
  const { acquire } = await import("../server/acquisitions.ts");
  for (const status of ["downloading", "error", "cancelled"] as const) {
    db.update(s.acquisitions).set({ status }).where(eq(s.acquisitions.id, id)).run();
    const before = snapshot();
    const request = { userId: 82, title, workId: "atomic-2", pack: wrong };
    await assert.rejects(acquire(link, request), { statusCode: 409 });
    await assert.rejects(acquireReplacing(link, request), { statusCode: 409 });
    assert.deepEqual(snapshot(), before);
  }
});

test("the ABB and MAM add routes reject English pack metadata for a German series before fetching files", async () => {
  const id = "sr-routes";
  seedSeries(id, "Route Saga", 2, (n) => `route-${n}`);
  sqlite.prepare("UPDATE user_saved_series SET language='de' WHERE series_id=?").run(id);
  sqlite.prepare("UPDATE series_catalogue_works SET language='de' WHERE series_id=?").run(id);
  const { setMamClient, createMamClient } = await import("../server/sources/myanonamouse.ts");
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/myanonamouse/audio-search.json", import.meta.url), "utf8"));
  fixture.data[0].title = "Route Saga Books 1-2";
  const previous = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response('<div class="postTitle"><h1>Route Saga Books 1-2</h1></div><div class="postInfo">Language: English</div><div class="postContent">An audiobook</div>');
  };
  db.insert(s.settings).values({ key: "mam", value: encrypt("a-session-of-twenty-chars") }).run();
  setMamClient(createMamClient({ fetch: async () => {
    requests++;
    return Response.json(fixture);
  }, session: () => "a-session-of-twenty-chars" }));
  try {
    const before = db.select().from(s.acquisitions).all();
    for (const [source, fields] of [["abb", { slug: "route-saga" }], ["mam", { id: "mam-1097985" }]] as const) {
      const result = await app.inject({ method: "POST", url: `/api/discover/${source}/add`, payload: { ...fields, workId: "route-1", pack: true } });
      assert.equal(result.statusCode, 409, result.body);
      assert.match(result.json().error, /selected editions/);
    }
    assert.equal(requests, 2);
    assert.deepEqual(db.select().from(s.acquisitions).all(), before);
  } finally {
    globalThis.fetch = previous;
    setMamClient(null);
    db.delete(s.settings).where(eq(s.settings.key, "mam")).run();
  }
});

test("same-hash Get checks the selected edition with and without a pack request, including late MAM conflicts", async () => {
  const { acquire, setAcquireDeps } = await import("../server/acquisitions.ts");
  const { mam } = await import("../server/sources/myanonamouse.ts");
  const seriesId = "sr-shared-hash";
  const title = "Same Saga Books 1-2";
  seedSeries(seriesId, "Same Saga", 2, (n) => `same-en-${n}`);
  // A German work has exactly the title and number of the English one. The existing pack predates edition IDs.
  const workId = "same-de";
  db.insert(s.works).values({ id: workId, title: "Alpha", author: "Ada Author", description: "", genre: "", year: 2020 }).run();
  sqlite.prepare("INSERT INTO series_catalogue_works(series_id,book_id,work_id,title,position,unreleased,language) VALUES(?,'bk-de',?,'Alpha',1,0,'de')").run(seriesId, workId);
  sqlite.prepare("INSERT INTO user_saved_series_works(user_id,series_id,book_id,work_id,introduced) VALUES(1,?,'bk-de',?,1)").run(seriesId, workId);
  db.insert(s.editions).values({ id: "removed-de", workId, cover: "", narrator: "N", rating: 0, sourceLabel: "Local" }).run();
  db.insert(s.userHiddenLibrary).values({ userId: 1, bookId: "removed-de" }).run();
  const torrent = readFileSync(new URL("./fixtures/myanonamouse/892986.torrent", import.meta.url));
  const { torrentFacts } = await import("../server/sources/torrent.ts");
  const hash = torrentFacts(torrent).hash;
  const link = magnet(hash, title);
  const id = "pack-existing-hash";
  db.insert(s.acquisitions).values({
    id, hash, magnet: link, backend: "local", title, author: "Ada Author", cover: "", workId: "same-en-2", language: "English",
    status: "ready", progress: 1, createdAt: Date.now(), updatedAt: Date.now(),
  }).run();
  db.insert(s.userAcquisitions).values({ userId: 1, acquisitionId: id }).run();
  const legacy = { seriesId, seriesName: "Same Saga", volumes: [{ position: 1, title: "Alpha" }, { position: 2, title: "Beta" }],
    works: [{ workId: "same-en-2", position: 2, title: "Beta" }] };
  recordPack(id, legacy);
  const request = { ...legacy, works: [{ workId, position: 1, title: "Alpha" }] };
  const snapshot = () => [acquisitionOf(hash), db.select().from(s.acquisitionWorks).all(), db.select().from(s.acquisitionPacks).all(),
    db.select().from(s.userAcquisitions).all(), db.select().from(s.userLibrary).all(), db.select().from(s.userHiddenLibrary).all()];
  const before = snapshot();
  let reads = 0;
  setAcquireDeps({ mamTorrentFile: async () => { reads++; return torrent; } });
  try {
    for (const pack of [request, undefined]) {
      const metadata = { userId: 1, title, workId, pack };
      await assert.rejects(acquire(link, metadata), { statusCode: 409 });
      await assert.rejects(acquireReplacing(link, metadata), { statusCode: 409 });
      await assert.rejects(acquireReplacing("mam:892986", metadata), { statusCode: 409 });
      assert.deepEqual(snapshot(), before);
    }
    const selected = await app.inject({
      method: "POST", url: `/api/series/${seriesId}/works/bk-de/releases/select`, payload: { source: "mam", id: "mam-892986" },
    });
    assert.equal(selected.statusCode, 409, selected.body);
    assert.deepEqual(snapshot(), before, "the Series picker also leaves a removed work hidden");
    assert.equal(reads, 3);
    // A prior member and an unambiguous compatible edition can still join this exact release.
    await acquireReplacing(link, { userId: 1, title, workId: "same-en-2" });
    sqlite.prepare("UPDATE acquisition_packs SET volumes=? WHERE acquisition_id=?")
      .run(JSON.stringify(legacy.volumes.map((volume) => ({ ...volume, bookId: `${seriesId}-bk-${volume.position}`, language: "en" }))), id);
    db.update(s.acquisitions).set({ language: null }).where(eq(s.acquisitions.id, id)).run();
    const unnamed = snapshot();
    await assert.rejects(acquireReplacing(link, { userId: 1, title, workId: "same-en-1" }), { statusCode: 409 });
    assert.deepEqual(snapshot(), unnamed, "a catalogue ID and stored expected language cannot identify the files");
    db.update(s.acquisitions).set({ language: "English" }).where(eq(s.acquisitions.id, id)).run();
    await acquireReplacing(link, { userId: 1, title, workId: "same-en-1" });
    assert.equal(packRow(id, "same-en-1")?.position, 1);
    assert.equal(packRow(id, workId), undefined);
    const { controlAcquisition } = await import("../server/acquisitions.ts");
    db.update(s.acquisitions).set({ status: "cancelled" }).where(eq(s.acquisitions.id, id)).run();
    sqlite.prepare("UPDATE user_saved_series SET language='de' WHERE series_id=?").run(seriesId);
    const cancelled = snapshot();
    await assert.rejects(controlAcquisition(id, "retry", 1), { statusCode: 409 });
    assert.deepEqual(snapshot(), cancelled, "retry checks the current preference before resetting a cancelled pack");
  } finally {
    setAcquireDeps({ mamTorrentFile: (torrentId) => mam().torrentFile(torrentId) });
  }
});
