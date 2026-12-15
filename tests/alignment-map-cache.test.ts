import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const temp = mkdtempSync(join(tmpdir(), "sonder-mapcache-"));
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
delete process.env.APP_PASSWORD;
delete process.env.TRANSMISSION_RPC_URL;
delete process.env.ALIGNMENT_WORKER_URL;
delete process.env.ALIGNMENT_WORKER_TOKEN;
const { createApp } = await import("../server/app.ts");
const { db, sqlite } = await import("../server/db.ts");
const s = await import("../server/schema.ts");
const { readerFixture } = await import("./reader-fixture.ts");
const app = await createApp();
after(async () => {
  await app.close();
  sqlite.close();
  rmSync(temp, { recursive: true, force: true });
});
// A linked work, recording and ebook whose files exist, so /map can read them.
const epub = join(temp, "media", "ebooks", "mapcache.epub");
writeFileSync(epub, await readerFixture());
db.insert(s.works)
  .values({ id: "work-mc", title: "Map cache", author: "A", description: "", genre: "Fiction", year: 2000 })
  .run();
db.insert(s.editions)
  .values({ id: "edition-mc", workId: "work-mc", cover: "/covers/meditations.svg", narrator: "N", rating: 0, sourceLabel: "test", language: "en" })
  .run();
db.insert(s.recordings).values({ id: "recording-mc", editionId: "edition-mc" }).run();
db.insert(s.tracks)
  .values({ id: "mc-0", recordingId: "recording-mc", title: "Track 0", index: 0, duration: 640, chapters: [], source: epub, sourceType: "local" })
  .run();
db.insert(s.ebookEditions)
  .values({ id: "ebook-mc", workId: "work-mc", format: "epub", source: epub })
  .run();
// alignment_pair(ebook_id,recording_id) is unique: the stale job needs its
// own pair (same ebook file, different recording) so both jobs can exist.
db.insert(s.works)
  .values({ id: "work-mc2", title: "Map cache 2", author: "A", description: "", genre: "Fiction", year: 2000 })
  .run();
db.insert(s.editions)
  .values({ id: "edition-mc2", workId: "work-mc2", cover: "/covers/meditations.svg", narrator: "N", rating: 0, sourceLabel: "test", language: "en" })
  .run();
db.insert(s.recordings).values({ id: "recording-mc2", editionId: "edition-mc2" }).run();
db.insert(s.tracks)
  .values({ id: "mc2-0", recordingId: "recording-mc2", title: "Track 0", index: 0, duration: 640, chapters: [], source: epub, sourceType: "local" })
  .run();
db.insert(s.ebookEditions)
  .values({ id: "ebook-mc2", workId: "work-mc2", format: "epub", source: epub })
  .run();
function seedJob(id: string, status: string, fingerprint: string, ebookId = "ebook-mc", recordingId = "recording-mc") {
  const now = Date.now();
  const data = { id, ebookId, recordingId, status, progress: 1, intervals: [], fingerprint, audioFingerprint: "audio-v2:mc", createdAt: now, updatedAt: now };
  sqlite
    .prepare("INSERT INTO alignment_jobs(id,ebook_id,recording_id,data,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at")
    .run(id, ebookId, recordingId, JSON.stringify(data), now);
}

// A 410 (cancelled or stale map) is a cacheable status per RFC 9111, so a
// browser stores the response even without freshness headers. The cached 410
// then answers every later /map fetch — including after a rebuild — and the
// client treats it as a missing map forever. The route must opt out of HTTP
// caching so a cancelled job can be rebuilt and its map re-fetched (#28).
test("GET /map on a cancelled job returns 410 with Cache-Control: private, no-store", async () => {
  seedJob("job-mc-cancelled", "cancelled", "fingerprint-mc");
  const r = await app.inject({ method: "GET", url: "/api/alignments/job-mc-cancelled/map" });
  assert.equal(r.statusCode, 410, r.body);
  assert.equal(r.json().code, "alignment_cancelled");
  assert.equal(r.headers["cache-control"], "private, no-store");
});

test("GET /map on a stale job returns 410 with Cache-Control: private, no-store", async () => {
  seedJob("job-mc-stale", "ready", "fingerprint-mismatch", "ebook-mc2", "recording-mc2");
  const r = await app.inject({ method: "GET", url: "/api/alignments/job-mc-stale/map" });
  assert.equal(r.statusCode, 410, r.body);
  assert.equal(r.json().code, "alignment_stale");
  assert.equal(r.headers["cache-control"], "private, no-store");
});

test("a cached map is confirmed only for its exact intervals, current EPUB bytes and audio", async () => {
  const { audioFingerprint } = await import("../server/alignment.ts");
  const { ebookFingerprint } = await import("../server/reader.ts");
  const { cutCounts } = await import("../server/epub-cut-runner.ts");
  const { readFileSync, utimesSync } = await import("node:fs");
  const started = cutCounts.started;
  const url = "/api/alignments/job-mc-checked/map";
  const ask = (version: string) => app.inject({ url, headers: { "x-sonder-map-version": version } });
  const time = new Date(1_700_000_000_000);
  utimesSync(epub, time, time);
  const data = {
    id: "job-mc-checked", ebookId: "ebook-mc", recordingId: "recording-mc",
    fingerprint: await ebookFingerprint("ebook-mc"), audioFingerprint: audioFingerprint("recording-mc"),
    intervals: [{ paragraphId: "0:0", start: 1, end: 5, trackId: "mc-0", confidence: 1, section: 0 }],
    createdAt: 1, updatedAt: 1, status: "ready",
  };
  const save = () => sqlite.prepare("INSERT OR REPLACE INTO alignment_jobs(id,ebook_id,recording_id,data,updated_at) VALUES(?,?,?,?,?)")
    .run(data.id, data.ebookId, data.recordingId, JSON.stringify(data), data.updatedAt);
  save();
  const first = (await ask("full")).json();
  assert.match(first.mapVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual(first.intervals, data.intervals);
  const checked = await ask(first.mapVersion);
  assert.equal(checked.headers["cache-control"], "private, no-store");
  assert.deepEqual(checked.json(), { unchanged: first.mapVersion });
  data.intervals[0].start = 2;
  save();
  const corrected = (await ask(first.mapVersion)).json();
  assert.notEqual(corrected.mapVersion, first.mapVersion);
  assert.deepEqual(corrected.intervals, data.intervals);
  sqlite.prepare("UPDATE tracks SET chapters='[{\"start\":0,\"title\":\"Changed\"}]' WHERE id='mc-0'").run();
  assert.equal((await ask(corrected.mapVersion)).statusCode, 410);
  sqlite.prepare("UPDATE tracks SET chapters='[]' WHERE id='mc-0'").run();
  const bytes = readFileSync(epub);
  bytes[0] ^= 1;
  writeFileSync(epub, bytes);
  utimesSync(epub, time, time);
  assert.equal(data.audioFingerprint, audioFingerprint("recording-mc"), "same size and mtime");
  const stale = await ask(corrected.mapVersion);
  assert.equal(stale.statusCode, 410);
  assert.equal(stale.json().code, "alignment_stale");
  assert.equal(cutCounts.started, started, "verification hashes bytes without cutting text");
});
