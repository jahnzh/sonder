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

function seedRecording(
  tag: string,
  title: string,
  tracks: { id: string; title: string; index: number }[],
) {
  const audioDir = join(temp, `audio-${tag}`);
  mkdirSync(audioDir, { recursive: true });

  const workId = `w-${tag}`;
  const editionId = `ed-${tag}`;
  const recordingId = `rec-${tag}`;
  const ebookId = `eb-${tag}`;

  db.insert(schema.works).values({
    id: workId, title, author: "Tolkien",
    description: "", genre: "Fantasy", year: 1955,
  }).run();
  db.insert(schema.editions).values({
    id: editionId, workId,
    cover: "", narrator: "", rating: 0, sourceLabel: "", language: "en",
  }).run();
  db.insert(schema.recordings).values({ id: recordingId, editionId }).run();
  db.insert(schema.ebookEditions).values({
    id: ebookId, workId, format: "epub", source: join(temp, `${tag}.epub`),
  }).run();

  for (const track of tracks) {
    const file = join(audioDir, `${track.id}.mp3`);
    writeFileSync(file, `fake-audio-${track.id}`);
    db.insert(schema.tracks).values({
      id: track.id, recordingId, title: track.title, index: track.index,
      duration: 600, chapters: [], source: file, sourceType: "local",
    }).run();
  }

  return { workId, editionId, recordingId, ebookId };
}

function orderedTrackIds(recordingId: string) {
  return db
    .select({ id: schema.tracks.id, index: schema.tracks.index })
    .from(schema.tracks)
    .where(eq(schema.tracks.recordingId, recordingId))
    .all()
    .sort((a, b) => a.index - b.index)
    .map((row) => row.id);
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

  assert.deepEqual(planTrackOrderFromAlignment(tracks, intervals), [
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

test("enforces the 0.85 overall internal monotonicity guard without letting one tiny noisy track veto a clean book", () => {
  const tracks = [
    { id: "t2", index: 0 },
    { id: "t1", index: 1 },
  ];
  // 2/4 forward on t2 + 5/5 forward on t1 = 7/9 (0.778) < 0.85 -> must refuse reorder.
  const noisy = [
    { paragraphId: "20:10", section: 20, trackId: "t2", start: 1, end: 2, confidence: 0.5 },
    { paragraphId: "12:1", section: 12, trackId: "t2", start: 3, end: 4, confidence: 0.5 },
    { paragraphId: "25:5", section: 25, trackId: "t2", start: 5, end: 6, confidence: 0.5 },
    { paragraphId: "10:1", section: 10, trackId: "t2", start: 7, end: 8, confidence: 0.5 },
    { paragraphId: "22:3", section: 22, trackId: "t2", start: 9, end: 10, confidence: 0.5 },
    ...makeIntervals("t1", 5, 0, 6),
  ];
  assert.equal(planTrackOrderFromAlignment(tracks, noisy), null);

  // Same 2/4 tiny noisy front-matter track alongside two clean 20-interval chapters: 40/42 (0.952) >= 0.85 -> allowed.
  const cleanBookWithSmallNoisyIntro = [
    { paragraphId: "3:4", section: 3, trackId: "intro", start: 1, end: 2, confidence: 0.5 },
    { paragraphId: "2:1", section: 2, trackId: "intro", start: 3, end: 4, confidence: 0.5 },
    { paragraphId: "4:2", section: 4, trackId: "intro", start: 5, end: 6, confidence: 0.5 },
    { paragraphId: "2:5", section: 2, trackId: "intro", start: 7, end: 8, confidence: 0.5 },
    { paragraphId: "3:9", section: 3, trackId: "intro", start: 9, end: 10, confidence: 0.5 },
    ...makeIntervals("ch1", 10, 0, 20),
    ...makeIntervals("ch2", 11, 0, 20),
  ];
  assert.deepEqual(
    planTrackOrderFromAlignment(
      [{ id: "ch2", index: 0 }, { id: "ch1", index: 1 }, { id: "intro", index: 2 }],
      cleanBookWithSmallNoisyIntro,
    ),
    ["intro", "ch1", "ch2"],
  );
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

test("applyAlignmentTrackOrder updates tracks.track_index, refreshes job + kept published_map + map.json, and is idempotent", () => {
  const { recordingId, ebookId } = seedRecording("rotk", "Return of the King", [
    { id: "tr-app", title: "Appendix A.mp3", index: 0 },
    { id: "tr-ch1", title: "Book V Ch 01.mp3", index: 1 },
    { id: "tr-ch2", title: "Book V Ch 02.mp3", index: 2 },
    { id: "tr-syn", title: "Synopsis.mp3", index: 3 },
  ]);

  // Also add a second ebook with an in-flight rebuild (`status: "queued"` + kept `published_map`).
  db.insert(schema.ebookEditions).values({
    id: "eb-rotk-2", workId: "w-rotk", format: "epub", source: join(temp, "rotk-2.epub"),
  }).run();

  const oldFp = audioFingerprint(recordingId);
  const intervals = [
    ...makeIntervals("tr-app", 30, 0, 10),
    ...makeIntervals("tr-ch1", 10, 0, 15),
    ...makeIntervals("tr-ch2", 11, 0, 15),
    ...makeIntervals("tr-syn", 7, 0, 8),
  ];

  const baseJob = {
    generation: "gen-1",
    recordingId,
    engine: "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2",
    outcome: "partial" as const,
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
    mode: "anchored" as const,
  };

  transition.putAlignmentJob({ ...baseJob, id: "job-rotk", ebookId, status: "partial", progress: 1 });
  const keptJob = transition.putAlignmentJob({
    ...baseJob, id: "job-rotk-rebuilding", ebookId: "eb-rotk-2", status: "partial", progress: 1,
  });
  // Queue a rebuild on job-rotk-rebuilding so `data.status === "queued"` while `published_map` holds the usable map.
  transition.queueRebuild(keptJob, {
    ...keptJob, generation: "gen-2", status: "queued", progress: 0, intervals: [], coverage: 0,
  });

  const result = applyAlignmentTrackOrder(recordingId, intervals, audioFingerprint);
  assert.equal(result.reordered, true);
  assert.deepEqual(result.order, ["tr-syn", "tr-ch1", "tr-ch2", "tr-app"]);
  assert.equal(result.refreshedJobs, 2);
  assert.deepEqual(orderedTrackIds(recordingId), ["tr-syn", "tr-ch1", "tr-ch2", "tr-app"]);

  const newFp = audioFingerprint(recordingId);
  assert.notEqual(newFp, oldFp);

  // Primary published job refreshed in DB and map.json.
  assert.equal(transition.alignmentJob("job-rotk").audioFingerprint, newFp);
  const diskPrimary = JSON.parse(readFileSync(join(process.env.MEDIA_ROOT!, "alignment", "job-rotk", "map.json"), "utf8"));
  assert.equal(diskPrimary.audioFingerprint, newFp);

  // Rebuilding job refreshed in both `data`, `published_map`, AND on-disk `map.json`.
  assert.equal(transition.alignmentJob("job-rotk-rebuilding").audioFingerprint, newFp);
  const keptRaw = sqlite.prepare("SELECT published_map FROM alignment_jobs WHERE id=?").pluck().get("job-rotk-rebuilding") as string;
  assert.equal(JSON.parse(keptRaw).audioFingerprint, newFp);
  const diskKept = JSON.parse(readFileSync(join(process.env.MEDIA_ROOT!, "alignment", "job-rotk-rebuilding", "map.json"), "utf8"));
  assert.equal(diskKept.audioFingerprint, newFp);

  // Running again (or via backfill) is an idempotent no-op.
  assert.equal(applyAlignmentTrackOrder(recordingId, intervals, audioFingerprint).reordered, false);
  assert.equal(backfillAlignmentTrackOrders(audioFingerprint).reordered, 0);
});

test("publishAlignmentWithTrackOrder reorders tracks on usable publish and skips reorder when rebuild is rejected (#379)", () => {
  const { recordingId, ebookId } = seedRecording("pub", "Two Towers", [
    { id: "pub-t2", title: "Ch 2.mp3", index: 0 },
    { id: "pub-t1", title: "Ch 1.mp3", index: 1 },
  ]);

  const fp = audioFingerprint(recordingId);
  const goodIntervals = [
    ...makeIntervals("pub-t2", 20, 0, 10),
    ...makeIntervals("pub-t1", 10, 0, 10),
  ];

  const keptJob = transition.putAlignmentJob({
    id: "job-pub",
    generation: "gen-old",
    ebookId,
    recordingId,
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

  // Case 1: Rejected rebuild -> must NOT reorder.
  const worseCandidate = {
    ...keptJob,
    intervals: [...makeIntervals("pub-t2", 20, 0, 5), ...makeIntervals("pub-t1", 10, 0, 5)],
    coverage: 0.1,
  };
  const rejected = publishAlignmentWithTrackOrder(worseCandidate, "partial", audioFingerprint);
  assert.equal(rejected.status, "error");
  assert.equal(rejected.outcome, "rejected");
  assert.deepEqual(orderedTrackIds(recordingId), ["pub-t2", "pub-t1"]);

  // Case 2: Usable publish succeeds -> auto-reorders tracks and updates job.audioFingerprint.
  transition.putAlignmentJob({ ...keptJob, status: "processing" });
  sqlite.prepare("UPDATE alignment_jobs SET published_map=NULL WHERE id=?").run(keptJob.id);
  const published = publishAlignmentWithTrackOrder(
    { ...keptJob, intervals: goodIntervals, coverage: 0.92 },
    "partial",
    audioFingerprint,
  );
  assert.equal(published.status, "partial");
  assert.deepEqual(orderedTrackIds(recordingId), ["pub-t1", "pub-t2"]);
  assert.equal(published.audioFingerprint, audioFingerprint(recordingId));
  assert.equal(transition.alignmentJob("job-pub").audioFingerprint, audioFingerprint(recordingId));
});

test("backfillAlignmentTrackOrders skips single-track recordings, picks highest-coverage map, and reorders inverted recordings once", () => {
  const single = seedRecording("single", "Single M4B", [
    { id: "m4b-0", title: "Book.m4b", index: 0 },
  ]);
  transition.putAlignmentJob({
    id: "job-single",
    generation: "gen-s",
    ebookId: single.ebookId,
    recordingId: single.recordingId,
    status: "partial",
    progress: 1,
    engine: "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2",
    outcome: "partial",
    error: null,
    warning: null,
    intervals: makeIntervals("m4b-0", 1, 0, 20),
    sectionsDone: [],
    elapsedSeconds: 30,
    fingerprint: "epub-fp-s",
    audioFingerprint: audioFingerprint(single.recordingId),
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    coverage: 0.95,
    pairings: [],
    mode: "anchored",
  });

  const multi = seedRecording("bf", "Backfill Book", [
    { id: "bf-ch1", title: "Chapter 1.mp3", index: 0 },
    { id: "bf-syn", title: "Synopsis.mp3", index: 1 },
  ]);
  const oldFp = audioFingerprint(multi.recordingId);
  transition.putAlignmentJob({
    id: "job-bf",
    generation: "gen-bf",
    ebookId: multi.ebookId,
    recordingId: multi.recordingId,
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
  // Only multi-track recordings are checked (rotk + pub + bf = 3, excluding single).
  assert.equal(first.reordered, 1);
  assert.equal(logs.length, 1);
  assert.deepEqual(orderedTrackIds(multi.recordingId), ["bf-syn", "bf-ch1"]);
  assert.equal(transition.alignmentJob("job-bf").audioFingerprint, audioFingerprint(multi.recordingId));

  // Second backfill is a complete no-op.
  assert.equal(backfillAlignmentTrackOrders(audioFingerprint, { info: (m) => logs.push(m) }).reordered, 0);
});
