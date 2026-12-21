// Discover's read of the server's works (#573): `GET /api/works`,
// `GET /api/discover/hardcover` (gone: 410) and the `saved` of `GET /api/discover/series`, on a throwaway
// database, read as the owner (the administrator), Sam and Kim (two users who are not).
//
// Works, in the order they are made (the newest last). The rows below are a database from before one library for
// every account (#968): the server's start gives every account every work with a file that an account has, so by the
// time the tests read, the works marked "a file, shared" are in all three libraries, the works with a file that
// nobody has are in none, and the others only where they were put.
// - w-matter "Matter" (Iain M. Banks): a recording with a file; put in the owner's library; matched to Hardcover 1001.
//   A file, shared.
// - w-windward "Look to Windward": a recording; put in the owner's library. A file, shared.
// - w-wasp "The Wasp Factory" (Iain Banks): a streamed recording (a file); in nobody's library.
// - w-cafe "Bjørn's Café" (Ana Núñez): an EPUB only (a file); in nobody's library.
// - w-sam-shelf "Excession": only a placeholder, in Sam's library; matched to Hardcover 1002. No file.
// - w-sam-ebook "Inversions": a placeholder put in Sam's library, and an EPUB. A file, shared.
// - w-consensus "The Player of Games": a placeholder in Sam's library and only an ebook set's consensus text. No file.
// - w-consensus-only "The Bridge" (Iain Banks): no audio edition, only a consensus text. No file.
// - w-removed "Walking on Glass" (Iain Banks): a recording; put in the owner's library (a file, shared), and removed by
//   him after the start.
// - 35 works "Limit Book <n>" by "Limit Author", without files.
// - w-new "Transition" (Iain Banks): a recording (a file), made last; in nobody's library.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkResult } from "../src/types.ts";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-discover-works-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.APP_PASSWORD = "admin-password";

const OWNER = "owner-token";
const SAM = "sam-token";
const KIM = "kim-token";
const T0 = Date.UTC(2026, 0, 1);

const { sqlite } = await import("../server/db.ts");
const { hashToken } = await import("../server/security.ts");
const { CONSENSUS_EBOOK_PREFIX } = await import("../server/ebook-set-consensus.ts");
{
  const run = (sql: string, ...args: unknown[]) => sqlite.prepare(sql).run(...args);
  const media = join(process.env.MEDIA_ROOT, "fixture");
  mkdirSync(media, { recursive: true });
  run("INSERT OR IGNORE INTO users(id,username,password_hash,role,created_at) VALUES(1,'admin',NULL,'admin',?)", T0);
  run("INSERT INTO users(id,username,password_hash,role,created_at) VALUES(2,'sam',NULL,'user',?)", T0);
  run("INSERT INTO users(id,username,password_hash,role,created_at) VALUES(3,'kim',NULL,'user',?)", T0);
  for (const [token, userId] of [[OWNER, 1], [SAM, 2], [KIM, 3]] as const)
    run("INSERT INTO sessions(token,expires_at,user_id) VALUES(?,?,?)", hashToken(token), Date.now() + 86_400_000, userId);
  const work = (id: string, title: string, author: string, year = 2000) =>
    run("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,?,?,?,?)", id, title, author, "", "Fiction", year);
  const edition = (id: string, workId: string, cover: string) =>
    run(
      "INSERT INTO audio_editions(id,work_id,cover,narrator,language,release_title,rating,source_label) VALUES(?,?,?,?,?,?,?,?)",
      id,
      workId,
      cover,
      "Narrator",
      "en",
      null,
      0,
      "Test",
    );
  /** A real audio edition: a recording with one track, a local file or a stream. */
  const audio = (editionId: string, workId: string, local = true) => {
    edition(editionId, workId, `/covers/${editionId}.jpg`);
    run("INSERT INTO recordings(id,edition_id) VALUES(?,?)", `rec-${editionId}`, editionId);
    const source = local ? join(media, `${editionId}.mp3`) : `https://audio.example/${editionId}.mp3`;
    if (local) writeFileSync(source, "audio");
    run(
      "INSERT INTO tracks(id,recording_id,title,track_index,duration,source,source_type,chapters) VALUES(?,?,?,?,?,?,?,?)",
      `t-${editionId}`,
      `rec-${editionId}`,
      "Part 1",
      0,
      600,
      source,
      local ? "local" : "remote",
      "[]",
    );
  };
  /** A placeholder: an audio edition whose recording has no track. */
  const placeholder = (editionId: string, workId: string) => {
    edition(editionId, workId, `https://assets.hardcover.app/${editionId}.jpg`);
    run("INSERT INTO recordings(id,edition_id) VALUES(?,?)", `recording-${editionId}`, editionId);
  };
  const ebook = (id: string, workId: string) => {
    const source = join(media, `${id.replace(/[^a-z0-9-]/gi, "_")}.epub`);
    writeFileSync(source, "epub");
    run("INSERT INTO ebook_editions(id,work_id,format,source) VALUES(?,?,?,?)", id, workId, "epub", source);
  };
  const shelf = (userId: number, editionId: string, addedAt: number) =>
    run("INSERT INTO user_library(user_id,book_id,status,added_at) VALUES(?,?,'unread',?)", userId, editionId, addedAt);

  work("w-matter", "Matter", "Iain M. Banks", 2008);
  audio("ed-matter", "w-matter");
  shelf(1, "ed-matter", T0);
  run("INSERT INTO hardcover_links(work_id,book_id,slug,series) VALUES('w-matter',1001,'matter','[]')");
  work("w-windward", "Look to Windward", "Iain M. Banks");
  audio("ed-windward", "w-windward");
  shelf(1, "ed-windward", T0 + 1);
  work("w-wasp", "The Wasp Factory", "Iain Banks", 1984);
  audio("ed-wasp", "w-wasp", false);
  work("w-cafe", "Bjørn's Café", "Ana Núñez");
  ebook("eb-cafe", "w-cafe");
  work("w-sam-shelf", "Excession", "Iain M. Banks");
  placeholder("hc-1002", "w-sam-shelf");
  shelf(2, "hc-1002", T0 + 2);
  run("INSERT INTO hardcover_links(work_id,book_id,slug,series) VALUES('w-sam-shelf',1002,'excession','[]')");
  work("w-sam-ebook", "Inversions", "Iain M. Banks");
  placeholder("hc-1003", "w-sam-ebook");
  shelf(2, "hc-1003", T0 + 3);
  ebook("eb-inversions", "w-sam-ebook");
  work("w-consensus", "The Player of Games", "Iain M. Banks");
  placeholder("hc-1005", "w-consensus");
  shelf(2, "hc-1005", T0 + 4);
  ebook(`${CONSENSUS_EBOOK_PREFIX}w-consensus`, "w-consensus");
  work("w-consensus-only", "The Bridge", "Iain Banks");
  ebook(`${CONSENSUS_EBOOK_PREFIX}w-consensus-only`, "w-consensus-only");
  work("w-removed", "Walking on Glass", "Iain Banks");
  audio("ed-removed", "w-removed");
  shelf(1, "ed-removed", T0 + 5);
  for (let n = 1; n <= 35; n++) work(`w-limit-${n}`, `Limit Book ${n}`, "Limit Author");
  work("w-new", "Transition", "Iain Banks", 2009);
  audio("ed-new", "w-new");
  run("INSERT INTO series_catalogue(id,name,author,book_count) VALUES('sr-culture','Culture','Iain M. Banks',10)");
  run("INSERT INTO user_saved_series(user_id,series_id,saved_at) VALUES(2,'sr-culture',?)", T0);
}

// Series come from AudiobookDB (#721 part b), answered from the recorded answers in `tests/audiobookdb-fixture.ts`.
process.env.AUDIOBOOKDB_API_KEY = "env-key";
const { createControl, fixtureFetch } = await import("./audiobookdb-fixture.ts");
const control = createControl();
const refuse: typeof fetch = async (input) => {
  throw new Error(`Unexpected external request: ${String(input)}`);
};
const clock = { now: () => Date.now(), sleep: async () => {} };
(await import("../server/audiobookdb.ts")).configureAudiobookDbForTests({ fetch: fixtureFetch(control, refuse), clock });
(await import("../server/openlibrary.ts")).configureOpenLibraryForTests({ fetch: fixtureFetch(control, refuse), clock });
control.series.set("sr-culture", { id: "sr-culture", name: "Culture", people: [{ name: "Iain M. Banks", role: { name: "Author" } }], bookCount: 10, books: [] });
control.series.set("sr-culture-other", { id: "sr-culture-other", name: "Culture", people: [{ name: "Someone Else", role: { name: "Author" } }], bookCount: 2, books: [] });

// The fixture is a library after the one-off start step (#555) ran: its ebook-only works outside the
// owner's library stay outside it, so the step is marked done before the server starts.
sqlite.prepare("INSERT INTO user_settings(user_id,key,value) VALUES(1,'shelfEbooksJoined','1')").run();
const { createApp } = await import("../server/app.ts");
const app = await createApp({ background: { manual: true } });

after(async () => {
  await app.close();
  sqlite.close();
});

const request = (token: string, url: string, method: "GET" | "PUT" | "DELETE" = "GET", payload?: Record<string, unknown>) =>
  payload === undefined
    ? app.inject({ method, url, cookies: { sonder_session: token } })
    : app.inject({ method, url, cookies: { sonder_session: token }, payload });

// The owner removes Walking on Glass the way the Book page does.
{
  const removed = await request(OWNER, "/api/works/w-removed/library", "DELETE");
  assert.equal(removed.statusCode, 200, removed.body);
}

async function works(token: string, q?: string) {
  const response = await request(token, q === undefined ? "/api/works" : `/api/works?q=${encodeURIComponent(q)}`);
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json() as { works: WorkResult[] };
  assert.deepEqual(Object.keys(body), ["works"]);
  return body.works;
}
const ids = (list: WorkResult[]) => list.map((work) => work.workId);

test("a search matches every word in the title or the author, ignoring case and accents", async () => {
  assert.deepEqual(ids(await works(OWNER, "MATTER banks")), ["w-matter"]);
  assert.deepEqual(ids(await works(OWNER, "iain wasp")), ["w-wasp"]);
  assert.deepEqual(ids(await works(OWNER, "banks matter excession")), []);
  for (const q of ["nunez cafe", "NÚÑEZ", "bjorn", "BJØRN café", "bjørn's"])
    assert.deepEqual(ids(await works(OWNER, q)), ["w-cafe"], q);
  assert.deepEqual(ids(await works(OWNER, "  walking   GLASS ")), ["w-removed"], "a removed work is still found by a search");
});

test("a search lists the user's library works first, then by title; a work with a file that an account has is in every library (#968)", async () => {
  // The owner's library holds every work with a file that an account has, but the one he removed. The works with a
  // file that nobody has (The Wasp Factory, Transition) are in no library.
  const owner = await works(OWNER, "banks");
  assert.deepEqual(ids(owner), [
    "w-sam-ebook",
    "w-windward",
    "w-matter",
    "w-sam-shelf",
    "w-consensus-only",
    "w-consensus",
    "w-wasp",
    "w-new",
    "w-removed",
  ]);
  assert.deepEqual(owner.filter((work) => work.inLibrary).map((work) => work.workId), ["w-sam-ebook", "w-windward", "w-matter"]);
  const sam = await works(SAM, "banks");
  assert.deepEqual(ids(sam), [
    "w-sam-shelf",
    "w-sam-ebook",
    "w-windward",
    "w-matter",
    "w-consensus",
    "w-removed",
    "w-consensus-only",
    "w-wasp",
    "w-new",
  ]);
  assert.deepEqual(
    sam.filter((work) => work.inLibrary).map((work) => work.workId),
    ["w-sam-shelf", "w-sam-ebook", "w-windward", "w-matter", "w-consensus", "w-removed"],
    "inLibrary is Sam's own: his two books without a file, and the owner's removal is not his",
  );
});

test("a work whose only audio is a placeholder hidden from the user, and that has no ebook, is left out", async () => {
  // Kim may not see Sam's placeholders of books without a file; Inversions has an ebook, so it is in every library.
  const kim = await works(KIM, "banks");
  assert.deepEqual(ids(kim), ["w-sam-ebook", "w-windward", "w-matter", "w-removed", "w-consensus-only", "w-wasp", "w-new"]);
  assert.deepEqual(kim.filter((work) => !work.inLibrary).map((work) => work.workId), ["w-consensus-only", "w-wasp", "w-new"]);
  assert.ok(!ids(await works(KIM, "excession")).length);
  assert.ok(!ids(await works(KIM, "player games")).length, "a consensus text does not make a hidden placeholder visible");
  // Inversions is in Kim's library through its placeholder (#968), which lends it its cover.
  assert.equal(kim.find((work) => work.workId === "w-sam-ebook")?.cover, "https://assets.hardcover.app/hc-1003.jpg");
  // Visible to its owner (Sam has it in the library) and to the administrator.
  assert.deepEqual(ids(await works(SAM, "excession")), ["w-sam-shelf"]);
  assert.deepEqual(
    (await works(SAM, "excession"))[0],
    {
      workId: "w-sam-shelf",
      title: "Excession",
      author: "Iain M. Banks",
      year: 2000,
      cover: "https://assets.hardcover.app/hc-1002.jpg",
      inLibrary: true,
      hasAudiobook: false,
      hasEbook: false,
      hardcoverId: 1002,
      wantToRead: false,
    },
  );
  assert.deepEqual(ids(await works(OWNER, "excession")), ["w-sam-shelf"]);
  // Every result opens: the one-work read follows the same rule.
  assert.equal((await request(KIM, "/api/works/w-sam-ebook")).statusCode, 200);
  assert.equal((await request(KIM, "/api/works/w-sam-shelf")).statusCode, 404);
  assert.equal((await request(KIM, "/api/works/w-consensus")).statusCode, 404);
});

test("a consensus text is not counted as an ebook", async () => {
  const sam = await works(SAM, "banks");
  const of = (workId: string) => sam.find((work) => work.workId === workId)!;
  assert.deepEqual([of("w-consensus").hasEbook, of("w-consensus").hasAudiobook], [false, false]);
  assert.deepEqual([of("w-consensus-only").hasEbook, of("w-consensus-only").hasAudiobook], [false, false]);
  assert.deepEqual([of("w-sam-ebook").hasEbook, of("w-sam-ebook").hasAudiobook], [true, false]);
  assert.deepEqual([of("w-wasp").hasEbook, of("w-wasp").hasAudiobook], [false, true]);
  assert.ok(!ids(await works(SAM)).includes("w-consensus-only"), "a consensus text is not a file either");
});

test("the full shape of a result", async () => {
  assert.deepEqual(await works(OWNER, "matter"), [
    {
      workId: "w-matter",
      title: "Matter",
      author: "Iain M. Banks",
      year: 2008,
      cover: "/covers/ed-matter.jpg",
      inLibrary: true,
      hasAudiobook: true,
      hasEbook: false,
      hardcoverId: 1001,
      wantToRead: false,
    },
  ]);
});

test("at most 30 works answer, in title order with numbers in order", async () => {
  const list = await works(OWNER, "limit author");
  assert.equal(list.length, 30);
  assert.deepEqual(
    ids(list),
    Array.from({ length: 30 }, (_, index) => `w-limit-${index + 1}`),
  );
});

test("without a query: the works with a file that are not in the library, which nobody has or the user removed (#968), the newest first", async () => {
  // The works with a file that no account has (Transition, Bjørn's Café, The Wasp Factory) are in no library and
  // are listed to everyone; so is Walking on Glass to the owner, who removed it. Works without a file (Excession,
  // The Player of Games, The Bridge, the Limit books) are never listed.
  assert.deepEqual(ids(await works(OWNER)), ["w-new", "w-removed", "w-cafe", "w-wasp"]);
  // An empty or blank query is the same list.
  assert.deepEqual(ids(await works(OWNER, "")), ["w-new", "w-removed", "w-cafe", "w-wasp"]);
  assert.deepEqual(ids(await works(OWNER, "  ")), ["w-new", "w-removed", "w-cafe", "w-wasp"]);
  // Kim and Sam removed nothing: the owner's removal is not theirs.
  assert.deepEqual(ids(await works(KIM)), ["w-new", "w-cafe", "w-wasp"]);
  assert.deepEqual(ids(await works(SAM)), ["w-new", "w-cafe", "w-wasp"]);
  assert.ok((await works(SAM)).every((work) => !work.inLibrary));
  // Kim wants nothing of The Wasp Factory, and says so before anybody has it.
  assert.equal((await request(KIM, "/api/works/w-wasp/library", "DELETE")).statusCode, 200);
  // Sam adds two of them: each joins his library, and the library of every account that has not removed it.
  for (const workId of ["w-wasp", "w-new"]) assert.equal((await request(SAM, `/api/works/${workId}/library`, "PUT")).statusCode, 200);
  assert.deepEqual(ids(await works(SAM)), ["w-cafe"]);
  assert.deepEqual(ids(await works(OWNER)), ["w-removed", "w-cafe"]);
  assert.deepEqual(ids(await works(KIM)), ["w-cafe", "w-wasp"], "the book Kim removed stays out of her library");
  // Sam removes them again: his list is those, the newest work first, each to be added again; nobody else's changes.
  for (const workId of ["w-wasp", "w-new"]) assert.equal((await request(SAM, `/api/works/${workId}/library`, "DELETE")).statusCode, 200);
  const sam = await works(SAM);
  assert.deepEqual(ids(sam), ["w-new", "w-cafe", "w-wasp"]);
  assert.ok(sam.every((work) => !work.inLibrary));
  assert.deepEqual(ids(await works(OWNER)), ["w-removed", "w-cafe"]);
  assert.deepEqual(ids(await works(KIM)), ["w-cafe", "w-wasp"]);
  assert.equal((await request(SAM, "/api/works/w-wasp/library", "PUT")).statusCode, 200);
  assert.equal((await request(SAM, "/api/works/w-new/library", "PUT")).statusCode, 200);
  assert.deepEqual(ids(await works(SAM)), ["w-cafe"]);
});

test("a query of one character or more than 150 is refused", async () => {
  assert.equal((await request(OWNER, "/api/works?q=a")).statusCode, 400);
  assert.equal((await request(OWNER, `/api/works?q=${"a".repeat(151)}`)).statusCode, 400);
  assert.equal((await request(OWNER, `/api/works?q=${"a".repeat(150)}`)).statusCode, 200);
});

test("Discover's Hardcover search is gone: an older build's call answers 410 to anyone", async () => {
  for (const token of [OWNER, KIM]) {
    const response = await request(token, "/api/discover/hardcover?q=matter%20banks");
    assert.equal(response.statusCode, 410, response.body);
    assert.equal((response.json() as { code: string }).code, "hardcover_removed");
  }
});

test("series search says which series the user saved", async () => {
  const series = async (token: string) => {
    const response = await request(token, "/api/discover/series?q=culture");
    assert.equal(response.statusCode, 200, response.body);
    return (response.json() as { id: string; saved: boolean }[]).map((entry) => [entry.id, entry.saved]);
  };
  assert.deepEqual(await series(SAM), [
    ["sr-culture", true],
    ["sr-culture-other", false],
  ]);
  assert.deepEqual(await series(KIM), [
    ["sr-culture", false],
    ["sr-culture-other", false],
  ], "Sam's saved series are not Kim's");
});

test("a typo in a title, author or series still needs every word, the right number and a visible work", async () => {
  assert.deepEqual(ids(await works(SAM, "Excesison")), ["w-sam-shelf"]);
  assert.deepEqual(ids(await works(KIM, "Excesison")), []);
  assert.deepEqual(ids(await works(SAM, "BnakS Matter")), ["w-matter"]);
  assert.deepEqual(ids(await works(SAM, "Bjorns-Cafe")), ["w-cafe"]);
  assert.deepEqual(ids(await works(SAM, "Limti Book 1")), ["w-limit-1"]);
  assert.deepEqual(ids(await works(SAM, "Limti Book 40")), []);
  assert.deepEqual(ids(await works(SAM, "Limti Bokk 1")), []);
  assert.deepEqual(ids(await works(SAM, "it")), []);
  sqlite.prepare("INSERT INTO series_catalogue_works(series_id,book_id,work_id,title) VALUES('sr-culture','b1','w-sam-shelf','Excession')").run();
  assert.deepEqual(ids(await works(SAM, "Cultuer")), ["w-sam-shelf"]);
  assert.deepEqual(ids(await works(KIM, "Cultuer")), []);
});

test("local edition metadata breaks ties after exact spelling and before title order", async () => {
  for (const [id, title, language] of [
    ["a", "Der Zauberberg", "en"], ["b", "Der Zauberberg", "German"], ["c", "Der Zauberbreg", "de"],
  ]) {
    sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,'Thomas Mann','','',1924)").run(id, title);
    sqlite.prepare("INSERT INTO audio_editions(id,work_id,language,cover,narrator,rating,source_label) VALUES(?,?,?,'','',0,'Test')").run(id, id, language);
  }
  assert.deepEqual(ids(await works(OWNER, "Der Zauberberg")), ["b", "a", "c"]);
  assert.deepEqual(ids(await works(OWNER, "Zauberberg")), ["a", "b", "c"]);
});
