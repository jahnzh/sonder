import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-track-order-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
delete process.env.APP_PASSWORD;
mkdirSync(process.env.MEDIA_ROOT, { recursive: true });

const { db, sqlite } = await import("../server/db.ts");
const schema = await import("../server/schema.ts");
const { eq } = await import("drizzle-orm");
const { audioFingerprint } = await import("../server/alignment.ts");
const transition = await import("../server/alignment-transitions.ts");
const {
  planTrackOrderFromAlignment,
  applyAlignmentTrackOrder,
  publishAlignmentWithTrackOrder,
  backfillAlignmentTrackOrders,
} = await import("../server/alignment-track-order.ts");

function makeIntervals(trackId: string, section: number, startPara: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    paragraphId: `${section}:${startPara + i}`,
    section,
    trackId,
    start: i * 4,
    end: i * 4 + 3.5,
    confidence: 0.65,
  }));
}

test("reorders alphabetically inverted multi-track recordings by continuous EPUB order and parks unmapped tracks at the end", () => {
  const tracks = [
    { id: "app-p2", index: 0 },
    { id: "app-p3", index: 1 },
    { id: "app-p1", index: 2 },
    { id: "ch1", index: 3 },
    { id: "ch2", index: 4 },
    { id: "note-stray", index: 5 },
    { id: "prologue-unmapped", index: 6 },
    { id: "synopsis", index: 7 },
  ];
  const intervals = [
    // Opening title credit on ch1 should not pull ch1 ahead of synopsis (median wins over min).
    { paragraphId: "2:2", section: 2, trackId: "ch1", start: 0, end: 1.2, confidence: 0.65 },
    ...makeIntervals("app-p2", 31, 200, 10),
    ...makeIntervals("app-p3", 31, 400, 10),
    ...makeIntervals("app-p1", 30, 10, 12),
    ...makeIntervals("ch1", 10, 0, 20).map((iv) => ({ ...iv, start: iv.start + 5, end: iv.end + 5 })),
    ...makeIntervals("ch2", 11, 0, 20),
    // Single stray match on an unmapped bonus track must NOT promote it as anchored.
    { paragraphId: "37:1552", section: 37, trackId: "note-stray", start: 10, end: 12, confidence: 0.2 },
    ...makeIntervals("synopsis", 7, 0, 8),
  ];

  const planned = planTrackOrderFromAlignment(tracks, intervals);
  assert.deepEqual(planned, [
    "synopsis",
    "ch1",
    "ch2",
    "app-p1",
    "app-p2",
    "app-p3",
    "note-stray",
    "prologue-unmapped",
  ]);
});

test("returns null when anchored tracks are already monotonic in EPUB order", () => {
  const tracks = [
    { id: "ch1", index: 0 },
    { id: "bonus-intro", index: 1 },
    { id: "ch2", index: 2 },
  ];
  const intervals = [
    ...makeIntervals("ch1", 10, 0, 10),
    ...makeIntervals("ch2", 11, 0, 10),
  ];
  assert.equal(planTrackOrderFromAlignment(tracks, intervals), null);
});

test("returns null when internal track continuity is noisy/non-monotonic", () => {
  const tracks = [
    { id: "t2", index: 0 },
    { id: "t1", index: 1 },
  ];
  // Scrambled non-monotonic matches inside tracks (not continuous with EPUB)
  const intervals = [
    { paragraphId: "20:10", section: 20, trackId: "t2", start: 1, end: 2, confidence: 0.5 },
    { paragraphId: "12:1", section: 12, trackId: "t2", start: 3, end: 4, confidence: 0.5 },
    { paragraphId: "25:5", section: 25, trackId: "t2", start: 5, end: 6, confidence: 0.5 },
    { paragraphId: "10:1", section: 10, trackId: "t2", start: 7, end: 8, confidence: 0.5 },
    { paragraphId: "22:3", section: 22, trackId: "t2", start: 9, end: 10, confidence: 0.5 },
    ...makeIntervals("t1", 5, 0, 6),
  ];
  assert.equal(planTrackOrderFromAlignment(tracks, intervals), null);
});

test("returns null for single-track recordings or fewer than two anchored tracks", () => {
  assert.equal(
    planTrackOrderFromAlignment([{ id: "m4b", index: 0 }], makeIntervals("m4b", 1, 0, 20)),
    null,
  );
  assert.equal(
    planTrackOrderFromAlignment(
      [{ id: "t0", index: 0 }, { id: "t1", index: 1 }],
      makeIntervals("t1", 1, 0, 10),
    ),
    null,
  );
});

test("applyAlignmentTrackOrder updates tracks.track_index, refreshes job audioFingerprint & map.json, and avoids stale rebuilds", () => {
  const audioDir = join(temp, "audio");
  mkdirSync(audioDir, { recursive: true });
  const files = ["app.mp3", "ch1.mp3", "ch2.mp3", "syn.mp3"].map((name) => {
    const file = join(audioDir, name);
    writeFileSync(file, `fake-audio-${name}`);
    return file;
  });

  db.insert(schema.works).values({
    id: "w-rotk", title: "Return of the King", author: "Tolkien",
    description: "", genre: "Fantasy", year: 1955,
  }).run();
  db.insert(schema.editions).values({
    id: "ed-rotk", workId: "w-rotk",
    cover: "", narrator: "", rating: 0, sourceLabel: "", language: "en",
  }).run();
  db.insert(schema.recordings).values({ id: "rec-rotk", editionId: "ed-rotk" }).run();
  db.insert(schema.ebookEditions).values({
    id: "eb-rotk", workId: "w-rotk", format: "epub", source: join(temp, "rotk.epub"),
  }).run();

  const initialTracks = [
    { id: "tr-app", title: "Appendix A.mp3", index: 0, source: files[0] },
    { id: "tr-ch1", title: "Book V Ch 01.mp3", index: 1, source: files[1] },
    { id: "tr-ch2", title: "Book V Ch 02.mp3", index: 2, source: files[2] },
    { id: "tr-syn", title: "Synopsis.mp3", index: 3, source: files[3] },
  ];
  for (const t of initialTracks) {
    db.insert(schema.tracks).values({
      id: t.id, recordingId: "rec-rotk", title: t.title, index: t.index,
      duration: 600, chapters: [], source: t.source, sourceType: "local",
    }).run();
  }

  const oldFp = audioFingerprint("rec-rotk");
  const intervals = [
    ...makeIntervals("tr-app", 30, 0, 10),
    ...makeIntervals("tr-ch1", 10, 0, 15),
    ...makeIntervals("tr-ch2", 11, 0, 15),
    ...makeIntervals("tr-syn", 7, 0, 8),
  ];

  const job = transition.putAlignmentJob({
    id: "job-rotk",
    generation: "gen-1",
    ebookId: "eb-rotk",
    recordingId: "rec-rotk",
    status: "partial",
    progress: 1,
    engine: "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2",
    outcome: "partial",
    error: null,
    warning: null,
    intervals,
    sectionsDone: [],
    elapsedSeconds: 120,
    fingerprint: "epub-fp-1",
    audioFingerprint: oldFp,
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    coverage: 0.85,
    pairings: [],
    mode: "anchored",
  });

  // Also seed a kept published_map to confirm both data and published_map refresh cleanly.
  sqlite.prepare("UPDATE alignment_jobs SET published_map=? WHERE id=?").run(JSON.stringify(job), job.id);

  const result = applyAlignmentTrackOrder("rec-rotk", intervals, audioFingerprint);
  assert.equal(result.reordered, true);
  assert.deepEqual(result.order, ["tr-syn", "tr-ch1", "tr-ch2", "tr-app"]);

  const orderedRows = db
    .select()
    .from(schema.tracks)
    .where(eq(schema.tracks.recordingId, "rec-rotk"))
    .all()
    .sort((a, b) => a.index - b.index);
  assert.deepEqual(
    orderedRows.map((row) => [row.id, row.index]),
    [["tr-syn", 0], ["tr-ch1", 1], ["tr-ch2", 2], ["tr-app", 3]],
  );

  // audioFingerprint changed, and both stored job data, published_map, and map.json now match the new fingerprint.
  const newFp = audioFingerprint("rec-rotk");
  assert.notEqual(newFp, oldFp);
  const updatedJob = transition.alignmentJob("job-rotk");
  assert.equal(updatedJob.audioFingerprint, newFp);

  const keptRaw = sqlite.prepare("SELECT published_map FROM alignment_jobs WHERE id=?").pluck().get("job-rotk") as string;
  assert.equal(JSON.parse(keptRaw).audioFingerprint, newFp);

  const diskMap = JSON.parse(readFileSync(join(process.env.MEDIA_ROOT!, "alignment", "job-rotk", "map.json"), "utf8"));
  assert.equal(diskMap.audioFingerprint, newFp);

  // Running again (or via backfill) is a clean idempotent no-op.
  assert.equal(applyAlignmentTrackOrder("rec-rotk", intervals, audioFingerprint).reordered, false);
  assert.equal(backfillAlignmentTrackOrders(audioFingerprint).reordered, 0);
});

test("publishAlignmentWithTrackOrder reorders tracks on usable publish and skips reorder when rebuild is rejected (#379)", () => {
  const audioDir = join(temp, "audio-pub");
  mkdirSync(audioDir, { recursive: true });
  const files = ["ch2.mp3", "ch1.mp3"].map((name) => {
    const file = join(audioDir, name);
    writeFileSync(file, `fake-${name}`);
    return file;
  });

  db.insert(schema.works).values({
    id: "w-pub", title: "Two Towers", author: "Tolkien",
    description: "", genre: "Fantasy", year: 1954,
  }).run();
  db.insert(schema.editions).values({
    id: "ed-pub", workId: "w-pub",
    cover: "", narrator: "", rating: 0, sourceLabel: "", language: "en",
  }).run();
  db.insert(schema.recordings).values({ id: "rec-pub", editionId: "ed-pub" }).run();
  db.insert(schema.ebookEditions).values({
    id: "eb-pub", workId: "w-pub", format: "epub", source: join(temp, "tt.epub"),
  }).run();

  db.insert(schema.tracks).values([
    { id: "pub-t2", recordingId: "rec-pub", title: "Ch 2.mp3", index: 0, duration: 600, chapters: [], source: files[0], sourceType: "local" },
    { id: "pub-t1", recordingId: "rec-pub", title: "Ch 1.mp3", index: 1, duration: 600, chapters: [], source: files[1], sourceType: "local" },
  ]).run();

  const fp = audioFingerprint("rec-pub");
  const goodIntervals = [
    ...makeIntervals("pub-t2", 20, 0, 10),
    ...makeIntervals("pub-t1", 10, 0, 10),
  ];

  // Case 1: Rejected rebuild (kept map has 0.90 coverage, candidate has 0.10 coverage) -> must NOT reorder!
  const keptJob = transition.putAlignmentJob({
    id: "job-pub",
    generation: "gen-old",
    ebookId: "eb-pub",
    recordingId: "rec-pub",
    status: "processing",
    progress: 0.9,
    engine: "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2",
    error: null,
    warning: null,
    intervals: [],
    sectionsDone: [],
    elapsedSeconds: 50,
    fingerprint: "epub-fp-tt",
    audioFingerprint: fp,
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000,
    coverage: 0,
    pairings: [],
    mode: "anchored",
  });
  sqlite.prepare("UPDATE alignment_jobs SET published_map=? WHERE id=?").run(
    JSON.stringify({ ...keptJob, status: "partial", coverage: 0.9, intervals: goodIntervals }),
    keptJob.id,
  );

  const worseCandidate = {
    ...keptJob,
    intervals: [...makeIntervals("pub-t2", 20, 0, 5), ...makeIntervals("pub-t1", 10, 0, 5)],
    coverage: 0.1,
  };
  const rejected = publishAlignmentWithTrackOrder(worseCandidate, "partial", audioFingerprint);
  assert.equal(rejected.status, "error");
  assert.equal(rejected.outcome, "rejected");
  const stillInverted = db.select().from(schema.tracks).where(eq(schema.tracks.recordingId, "rec-pub")).all().sort((a, b) => a.index - b.index);
  assert.deepEqual(stillInverted.map((r) => r.id), ["pub-t2", "pub-t1"]);

  // Case 2: Usable publish succeeds -> auto-reorders tracks and updates job.audioFingerprint!
  transition.putAlignmentJob({ ...keptJob, status: "processing" });
  sqlite.prepare("UPDATE alignment_jobs SET published_map=NULL WHERE id=?").run(keptJob.id);
  const candidate = {
    ...keptJob,
    intervals: goodIntervals,
    coverage: 0.92,
  };
  const published = publishAlignmentWithTrackOrder(candidate, "partial", audioFingerprint);
  assert.equal(published.status, "partial");
  const fixed = db.select().from(schema.tracks).where(eq(schema.tracks.recordingId, "rec-pub")).all().sort((a, b) => a.index - b.index);
  assert.deepEqual(fixed.map((r) => r.id), ["pub-t1", "pub-t2"]);
  assert.equal(published.audioFingerprint, audioFingerprint("rec-pub"));
  assert.equal(transition.alignmentJob("job-pub").audioFingerprint, audioFingerprint("rec-pub"));
});

test("backfillAlignmentTrackOrders picks highest-coverage map per recording and reorders inverted recordings once", () => {
  const audioDir = join(temp, "audio-bf");
  mkdirSync(audioDir, { recursive: true });
  const files = ["syn-end.mp3", "ch1.mp3"].map((name) => {
    const file = join(audioDir, name);
    writeFileSync(file, `fake-${name}`);
    return file;
  });

  db.insert(schema.works).values({
    id: "w-bf", title: "Backfill Book", author: "Author",
    description: "", genre: "Fiction", year: 2020,
  }).run();
  db.insert(schema.editions).values({
    id: "ed-bf", workId: "w-bf",
    cover: "", narrator: "", rating: 0, sourceLabel: "", language: "en",
  }).run();
  db.insert(schema.recordings).values({ id: "rec-bf", editionId: "ed-bf" }).run();
  db.insert(schema.ebookEditions).values({
    id: "eb-bf", workId: "w-bf", format: "epub", source: join(temp, "bf.epub"),
  }).run();
  db.insert(schema.tracks).values([
    { id: "bf-ch1", recordingId: "rec-bf", title: "Chapter 1.mp3", index: 0, duration: 500, chapters: [], source: files[1], sourceType: "local" },
    { id: "bf-syn", recordingId: "rec-bf", title: "Synopsis.mp3", index: 1, duration: 120, chapters: [], source: files[0], sourceType: "local" },
  ]).run();

  const oldFp = audioFingerprint("rec-bf");
  transition.putAlignmentJob({
    id: "job-bf",
    generation: "gen-bf",
    ebookId: "eb-bf",
    recordingId: "rec-bf",
    status: "partial",
    progress: 1,
    engine: "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2",
    outcome: "partial",
    error: null,
    warning: null,
    intervals: [
      ...makeIntervals("bf-ch1", 8, 0, 12),
      ...makeIntervals("bf-syn", 5, 0, 8),
    ],
    sectionsDone: [],
    elapsedSeconds: 40,
    fingerprint: "epub-fp-bf",
    audioFingerprint: oldFp,
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    coverage: 0.94,
    pairings: [],
    mode: "anchored",
  });

  const logs: string[] = [];
  const first = backfillAlignmentTrackOrders(audioFingerprint, { info: (m) => logs.push(m) });
  assert.equal(first.reordered, 1);
  assert.equal(logs.length, 1);

  const ordered = db.select().from(schema.tracks).where(eq(schema.tracks.recordingId, "rec-bf")).all().sort((a, b) => a.index - b.index);
  assert.deepEqual(ordered.map((r) => r.id), ["bf-syn", "bf-ch1"]);
  assert.equal(transition.alignmentJob("job-bf").audioFingerprint, audioFingerprint("rec-bf"));

  // Second backfill is a complete no-op.
  assert.equal(backfillAlignmentTrackOrders(audioFingerprint, { info: (m) => logs.push(m) }).reordered, 0);
});
