import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";
import type { ActivityDeps } from "../server/activity-source.ts";
import type { AlignmentRow } from "../server/alignment-activity.ts";

const temp = tempDir("sonder-alignment-reads-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.ALIGNMENT_WORKER_TOKEN = "fixture";
const { sqlite } = await import("../server/db.ts");
const { alignmentSource } = await import("../server/alignment-activity.ts");
const { processAlignments, persistedPoolErrors } = await import("../server/alignment.ts");
const { alignmentIdForPair, listServedAlignmentJobs, listServedAlignmentSummaries, workingJobs } =
  await import("../server/alignment-transitions.ts");
after(() => sqlite.close());
beforeEach(() => { sqlite.exec("DELETE FROM alignment_jobs"); });

sqlite.exec(`
  INSERT INTO works VALUES('w','Book','Author','','',2020);
  INSERT INTO audio_editions(id,work_id,cover,narrator,rating,source_label) VALUES('a','w','','',0,'');
  INSERT INTO recordings VALUES('r1','a'),('r2','a'),('r3','a');
  INSERT INTO ebook_editions(id,work_id,format,source) VALUES('e1','w','epub',''),('e2','w','epub','');
`);
function insert(id: string, ebookId: string, recordingId: string, at: number, extra: object = {}) {
  const data = JSON.stringify({ id, ebookId, recordingId, updatedAt: at, status: "ready",
    intervals: [{ paragraphId: "large-map-marker", start: 1 }], ...extra });
  sqlite.prepare("INSERT INTO alignment_jobs(id,ebook_id,recording_id,data,updated_at) VALUES(?,?,?,?,?)")
    .run(id, ebookId, recordingId, data, at);
}

test("idle admission uses the working status index and never decodes a completed map", async () => {
  insert("done", "e1", "r1", 1);
  insert("paused", "e1", "r2", 2, { status: "paused" });
  const seen: string[] = [];
  const prepare = sqlite.prepare.bind(sqlite);
  (sqlite as { prepare: unknown }).prepare = (sql: string) => {
    seen.push(sql);
    return prepare(sql);
  };
  try {
    await processAlignments();
  } finally {
    (sqlite as { prepare: unknown }).prepare = prepare;
  }
  assert.ok(!seen.some((sql) => /\b(data|published_map)\b/.test(sql)), seen.join("\n"));
  const query = seen.find((sql) => sql.includes("alignment_working"));
  assert.ok(query);
  const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + query).all() as { detail: string }[];
  assert.match(plan.map((step) => step.detail).join("\n"), /SEARCH .*alignment_working_status/);

  sqlite.exec("UPDATE alignment_jobs SET data=json_set(data,'$.status','queued')");
  assert.deepEqual(workingJobs("active").map((job) => job.id), ["paused", "done"]);
  sqlite.exec("UPDATE alignment_jobs SET data=json_set(data,'$.status','cancelled') WHERE id='paused'");
  assert.deepEqual(workingJobs("active").map((job) => job.id), ["done"]);
  sqlite.exec("DELETE FROM alignment_jobs");
  assert.equal(sqlite.prepare("SELECT 1 FROM alignment_working").get(), undefined);
});

test("pair and ebook listings skip unrelated unreadable maps, keep ties stable and count the map in use", () => {
  insert("first", "e1", "r2", 10);
  insert("second", "e1", "r1", 10);
  insert("bad", "e2", "r1", 11);
  sqlite.exec(`
    UPDATE alignment_jobs SET published_map=data,data=json_set(data,'$.status','processing','$.intervals',json('[]')) WHERE id='first';
    UPDATE alignment_jobs SET data='broken' WHERE id='bad';
  `);
  assert.equal(alignmentIdForPair("e1", "r2"), "first");
  assert.deepEqual(listServedAlignmentJobs("e1").map((job) => job.id), ["first", "second"]);
  assert.deepEqual(listServedAlignmentSummaries({ ebookId: "e1" }).map((job) => job.id), ["first", "second"]);
  const pair = listServedAlignmentSummaries({ ebookId: "e1", recordingId: "r2" });
  assert.equal(pair.length, 1);
  assert.deepEqual([pair[0].status, pair[0].rebuild?.status, pair[0].intervalCount, pair[0].intervals],
    ["ready", "processing", 1, []]);
  assert.deepEqual(workingJobs("active").map((job) => job.id), ["first"]);
});

test("Activity and the pool share working metadata, including old successes and unreadable rows", async () => {
  insert("failure", "e1", "r1", 1, { status: "error", poolErrors: { lisa: "old", wsl: "offline" } });
  insert("success", "e1", "r2", 2, { pool: { hostId: "lisa", jobMediaRoot: "/job" } });
  insert("rebuild", "e1", "r3", 3);
  insert("bad", "e2", "r1", 4);
  sqlite.exec(`
    UPDATE alignment_jobs SET published_map=data,
      data=json_set(data,'$.status','processing','$.poolErrors',json('{"wsl":"new"}'),'$.progress',0.4) WHERE id='rebuild';
    UPDATE alignment_jobs SET data='broken' WHERE id='bad';
  `);
  const rows = alignmentSource.load(sqlite, { userId: 1, finishedSince: 3 }) as AlignmentRow[];
  assert.ok(rows.every((row) => !row.data.includes("large-map-marker")));
  assert.equal(rows.find((row) => row.id === "success")?.work, null);
  assert.equal(rows.find((row) => row.id === "rebuild")?.parsed?.progress, 0.4);
  assert.match(rows.find((row) => row.id === "bad")?.parsed?.error ?? "", /could not be read/);
  assert.deepEqual(persistedPoolErrors(), { wsl: "new" });
  sqlite.exec("DELETE FROM alignment_jobs");
  let errors;
  await alignmentSource.probe!({
    poolStatus: async (persisted: Partial<Record<string, string>>) => { errors = persisted; return { enabled: false, hosts: [] }; },
  } as unknown as ActivityDeps, rows);
  assert.deepEqual(errors, { wsl: "new" }, "the probe uses the same snapshot as Activity");
});
