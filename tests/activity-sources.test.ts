/**
 * Activity sources (ADR 0010, #392): each source walks every status its feature can store and shows the intended
 * Activity state; a stored status outside the vocabulary is failed with "Unknown status". The expected tables are
 * typed over each feature's vocabulary, so a status added to the feature without a decision here does not compile.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import type { ActivityItemAction, ActivityKind, ActivityState } from "../src/types.ts";
import type { AlignmentJob } from "../src/reading-types.ts";
import {
  ACQUISITION_STATUSES, BACKUP_RUN_STATUSES, SERVER_COPY_STATUSES, type AcquisitionJobStatus, type BackupRunStatus, type ServerCopyStatus,
} from "../server/schema.ts";
import type { SeriesAcquisitionJobStatus } from "../server/series-acquisition.ts";
import { ChangeTracker, buildActivity, collectActivity, registerActivity, type ActivityDeps } from "../server/activity.ts";
import { UNKNOWN_STATUS, defineSource, type ActivitySource } from "../server/activity-source.ts";
import { ACTIVITY_SOURCES } from "../server/activity-sources.ts";
import { acquisitionSource } from "../server/acquisitions-activity.ts";
import { serverCopySource } from "../server/downloads-activity.ts";
import { seriesAcquisitionSource } from "../server/series-acquisition-activity.ts";
import { alignmentSource } from "../server/alignment-activity.ts";
import { EBOOK_SET_IDLE_HOLDS, ebookSetSource, type EbookSetCheckStatus } from "../server/ebook-set-activity.ts";
import type { EbookSetHoldReason, EbookSetMemberStatus } from "../server/ebook-set.ts";
import { backupSource, type BackupRunRow } from "../server/backups-activity.ts";
import { PAUSABLE_PROCESSES } from "../server/activity-pause-model.ts";
import { guideSource, type GuideActivityRow } from "../server/guide-activity.ts";
import { GUIDE_JOB_STATUSES, type GuideJobStatus } from "../server/schema.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 14, 12, 0, 0);
const none = { value: null, failure: null };

/** The one item a source reports for one row, after Activity marked it. */
const itemFor = (source: ActivitySource<unknown, unknown>, row: unknown, now = NOW) =>
  buildActivity({ now, multiplier: 1, tracker: new ChangeTracker(), snapshots: [{ source, rows: [row], probe: none }] }).items[0];

const acquisitionRow = (status: string) => ({
  id: status, title: `Book ${status}`, author: "Card", backend: "local", status, progress: 0.5, error: null, created_at: NOW - 60 * MIN, updated_at: NOW - MIN,
});
const copyRow = (status: string) => ({
  recording_id: status, title: `Copy ${status}`, status, progress: 0.5, error: null, created_at: NOW - 60 * MIN, updated_at: NOW - MIN,
});
const seriesRow = (status: string, error: string | null = null, updated = NOW - MIN) => ({
  id: status, user: "admin", kind: "audio", title: `Volume ${status}`, status, error, updated_at: updated,
});
const alignmentRow = (status: string) => ({
  id: status, ebook_id: "eb", recording_id: "rec", title: status, data: JSON.stringify({ status, progress: 0.5 }), updated_at: NOW - MIN,
});
const ebookSetRow = (status: string, holdReason: string | null = null, evidence = "{}") => ({
  work_id: "work-1", ebook_id: `ebook-${status}-${holdReason}`, title: "Book", source_title: "Edition", status, hold_reason: holdReason, evidence,
  updated_at: NOW - MIN,
});

test("acquisitions: every status the writers use maps to its Activity state", () => {
  const expected = {
    checking: "running", preparing: "running", downloading: "running", paused: "paused", ready: "done", error: "failed", cancelled: "done",
  } satisfies Record<AcquisitionJobStatus, ActivityState>;
  // Retry when it failed, Resume when it is paused, through the server queue's control in Activity's Now (#515, #516).
  const actions = {
    checking: [], preparing: [], downloading: [], paused: ["resume"], ready: [], error: ["retry", "cancel"], cancelled: [],
  } satisfies Record<AcquisitionJobStatus, ActivityItemAction[]>;
  assert.deepEqual(Object.keys(expected).sort(), [...ACQUISITION_STATUSES].sort(), "the walk covers the whole vocabulary");
  for (const status of ACQUISITION_STATUSES) {
    const item = itemFor(acquisitionSource, acquisitionRow(status));
    assert.equal(item.state, expected[status], status);
    assert.equal(item.error, null, status);
    assert.deepEqual(item.facts, { kind: "acquisition", status, backend: "local" }, `${status}: the status word the writers store, and where it is fetched`);
    assert.deepEqual(item.actions, actions[status], `${status}: the actions it offers`);
  }
  assert.deepEqual(itemFor(acquisitionSource, acquisitionRow("exploded")).actions, [], "a status outside the vocabulary offers nothing");
});

test("copies to the server: every status the writers use maps to its Activity state", () => {
  const expected = {
    queued: "queued", downloading: "running", paused: "paused", ready: "done", error: "failed",
  } satisfies Record<ServerCopyStatus, ActivityState>;
  assert.deepEqual(Object.keys(expected).sort(), [...SERVER_COPY_STATUSES].sort(), "the walk covers the whole vocabulary");
  for (const status of SERVER_COPY_STATUSES) {
    const item = itemFor(serverCopySource, copyRow(status));
    assert.equal(item.state, expected[status], status);
    assert.equal(item.error, null, status);
    assert.deepEqual(item.facts, { kind: "server-copy", status }, `${status}: the status word the writers store`);
    assert.deepEqual(item.actions, [], `${status}: a copy offers no action on Activity`);
  }
});

test("alignment: every status of the job record maps to its Activity state", () => {
  const expected = {
    queued: "queued", copying: "running", processing: "running", paused: "paused",
    cancelled: "done", ready: "done", partial: "done", error: "failed",
  } satisfies Record<AlignmentJob["status"], ActivityState>;
  // Retry when it stopped, Resume when it is paused, through the reading sync route's resume (#515). A cancelled
  // one is finished.
  const actions = {
    queued: [], copying: [], processing: [], paused: ["resume"], cancelled: [], ready: [], partial: [], error: ["retry"],
  } satisfies Record<AlignmentJob["status"], ActivityItemAction[]>;
  for (const status of Object.keys(expected) as Array<AlignmentJob["status"]>) {
    const item = itemFor(alignmentSource, alignmentRow(status));
    assert.equal(item.state, expected[status], status);
    assert.equal(item.facts.kind, "alignment", status);
    assert.equal(item.facts.status, status, `${status}: the status word of the job record`);
    assert.deepEqual(item.actions, actions[status], `${status}: the actions it offers`);
  }
  const missing = itemFor(alignmentSource, { ...alignmentRow("x"), data: JSON.stringify({ progress: 0.5 }) });
  assert.equal(missing.state, "queued", "a record without a status has not started");
  assert.equal(missing.facts.status, "queued", "a record without a status reports the word it is read as");
  assert.deepEqual(missing.actions, []);
  const job = (data: Record<string, unknown> | string) =>
    itemFor(alignmentSource, { ...alignmentRow("x"), data: typeof data === "string" ? data : JSON.stringify(data) });
  assert.deepEqual(job({ status: "error", outcome: "rejected" }).actions, ["retry"], "a rejected rebuild is retried");
  assert.deepEqual(job({ status: "error", origin: "projected" }).actions, [], "a projected ebook-set map is rebuilt with its set, not alone");
  assert.deepEqual(job({ status: "paused", origin: "projected" }).actions, []);
  assert.deepEqual(job({ status: "error", outcome: "language_not_supported" }).actions, [], "a retry would fail the same way");
  assert.deepEqual(job("{not json").actions, [], "a record that cannot be read has no job to resume");
  assert.deepEqual(job({ status: "exploded" }).actions, [], "a status outside the vocabulary offers nothing");
});

test("alignment: a whole-book job is stuck only when its stage goes quiet for longer than it should, then offers Retry", async () => {
  const BOOK_ENGINE = "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2";
  const { bookWorkerJobId } = await import("../src/reading-types.ts");
  const { alignmentSource: source, QUIET_STAGE_MS } = await import("../server/alignment-activity.ts");
  const running = (state: string, counts: Record<string, unknown>, quietMs: number, audioSeconds: number | null = null) => {
    const data = { id: "job-1", generation: "g1", status: "processing", progress: 0.2, engine: BOOK_ENGINE, pool: { hostId: "lisa" },
      bookJob: { id: bookWorkerJobId({ id: "job-1", generation: "g1" }), hostId: "lisa", state, resumed: 0, startedAt: NOW - 3 * 60 * MIN, counts } };
    return itemFor(source, { ...alignmentRow("job-1"), data: JSON.stringify(data), updated_at: NOW - quietMs, audio_seconds: audioSeconds });
  };
  // The 25 Nov job: one M4B of 23.6 h, encoding on lisa's CPU. The worker now reports the audio it has encoded.
  const encoding = { tracksTotal: 1, tracksDecoded: 1, tracksEncoded: 0, encodeQueuePosition: 0, audioSecondsEncoded: 17300, audioSecondsTotal: 84845 };
  const moving = running("encoding", encoding, 2 * MIN);
  assert.equal(moving.stuck, null, "an encode that reports its audio is not stuck");
  assert.deepEqual(moving.facts.kind === "alignment" && moving.facts.audio, { done: 17300, total: 84845 });
  assert.deepEqual(moving.actions, []);
  const stalled = running("encoding", encoding, 50 * MIN);
  assert.deepEqual(stalled.stuck, { reason: "No progress on lisa for 50 min", known: true }, "the encoded audio stopped moving; the line leads with it");
  assert.deepEqual(stalled.actions, ["retry"], "Retry starts it again");
  assert.equal(stalled.attention, true);
  // A worker without the audio counts reports nothing until the file is done: the long bound of a quiet stage.
  const { audioSecondsEncoded: _done, audioSecondsTotal: _total, ...oldWorker } = encoding;
  assert.equal(running("encoding", oldWorker, 50 * MIN).stuck, null, "an older worker's one-file encode is not called stuck after 50 min");
  assert.deepEqual(running("encoding", oldWorker, QUIET_STAGE_MS + MIN).stuck, { reason: "No progress on lisa for 2 h", known: true });
  // With the recording's length known, an older worker's encode of it may take half of it (lisa: 3.6x realtime).
  assert.equal(running("encoding", oldWorker, 6 * 60 * MIN, 84845).stuck, null, "the live job of 25 Nov, 6 h into its encode");
  assert.deepEqual(running("encoding", oldWorker, 12 * 60 * MIN, 84845).actions, ["retry"], "past half the recording's length");
  for (const state of ["anchoring", "finishing"]) {
    assert.equal(running(state, {}, 50 * MIN).stuck, null, `${state} reports nothing until it ends`);
    assert.deepEqual(running(state, {}, QUIET_STAGE_MS + MIN).actions, ["retry"], `${state} quiet for far too long`);
  }
  assert.equal(running("encoding", { ...encoding, audioSecondsEncoded: 84845 }, 50 * MIN).stuck, null,
    "after the encode the text check reports nothing until it ends");
  assert.equal(running("aligning", { groupsTotal: 80, groupsDone: 3 }, 21 * MIN).stuck?.reason, "No progress on lisa for 21 min");
  // Waiting for another book's encode or a turn to resume is not stuck, however long it lasts.
  assert.equal(running("encoding", { ...encoding, encodeQueuePosition: 1 }, 10 * QUIET_STAGE_MS).stuck, null);
  assert.equal(running("encoding", { ...encoding, waitingForWindowRequests: true }, 10 * QUIET_STAGE_MS).stuck, null);
  assert.equal(running("queued", { resumeQueuePosition: 2 }, 10 * QUIET_STAGE_MS).stuck, null);
  assert.equal(running("decoding", { tracksTotal: 1, tracksDecoded: 1, waitingForDisk: true }, 10 * QUIET_STAGE_MS).stuck, null,
    "waiting while other books hold the worker's disk budget");
  // The older engine keeps the plain rule: no change for the source's threshold, no Retry while it runs.
  const older = itemFor(source, { ...alignmentRow("job-2"), data: JSON.stringify({ status: "processing", progress: 0.4 }), updated_at: NOW - 50 * MIN });
  assert.deepEqual(older.stuck, { reason: "No change for 50 min" });
  assert.deepEqual(older.actions, []);
});

test("alignment: Retry of a running whole-book job is accepted only while it is stuck", async () => {
  const BOOK_ENGINE = "ctc-wav2vec2-base-960h-torchaudio-2.8-book-v2";
  const { bookWorkerJobId } = await import("../src/reading-types.ts");
  const data = JSON.stringify({ id: "job-1", generation: "g1", status: "processing", progress: 0.3, engine: BOOK_ENGINE, pool: { hostId: "lisa" },
    bookJob: { id: bookWorkerJobId({ id: "job-1", generation: "g1" }), hostId: "lisa", state: "encoding", resumed: 0, startedAt: NOW,
      counts: { tracksTotal: 1, tracksEncoded: 0, audioSecondsEncoded: 600, audioSecondsTotal: 84845 } } });
  let updatedAt = NOW - 5 * MIN;
  const resumed: string[] = [];
  const deps = {
    sqlite: { prepare: () => ({ get: () => ({ data, updated_at: updatedAt }) }) },
    now: () => NOW, getSetting: () => undefined,
    resumeAlignment: async (id: string) => { resumed.push(id); return { id }; },
  } as unknown as ActivityDeps;
  const context = { deps, log: { info: () => {} }, userId: 1 } as unknown as Parameters<NonNullable<typeof alignmentSource.retry>>[1];
  await assert.rejects(alignmentSource.retry!("alignment:job-1", context), (error: { statusCode?: number }) => error.statusCode === 409,
    "a job that moves is not retried");
  updatedAt = NOW - 25 * MIN;
  assert.deepEqual(await alignmentSource.retry!("alignment:job-1", context), { ok: true, result: { id: "job-1" } });
  assert.deepEqual(resumed, ["job-1"]);
});

test("ebook-set checks: every member status and every hold the loop works on maps to its Activity state (#325)", () => {
  const expected = {
    pending: "running", awaiting_worker: "queued", evaluation_failed: "failed", accepted: "done", rejected: "done",
  } satisfies Record<EbookSetCheckStatus, ActivityState>;
  const statuses = { pending: true, held: true, accepted: true, rejected: true } satisfies Record<EbookSetMemberStatus, true>;
  const holds = { awaiting_audio: true, awaiting_worker: true, language_not_supported: true, evaluation_failed: true } satisfies Record<EbookSetHoldReason, true>;
  const walked = [
    ...Object.keys(statuses).filter((status) => status !== "held"),
    ...Object.keys(holds).filter((hold) => !(EBOOK_SET_IDLE_HOLDS as readonly string[]).includes(hold)),
  ];
  assert.deepEqual(walked.sort(), Object.keys(expected).sort(), "the walk covers the whole vocabulary");
  for (const status of Object.keys(statuses).filter((status) => status !== "held")) {
    const item = itemFor(ebookSetSource, ebookSetRow(status));
    assert.equal(item.state, expected[status as EbookSetCheckStatus], status);
    assert.deepEqual(item.facts, { kind: "ebook-set", status, holdReason: null }, `${status}: the member's status word`);
    assert.deepEqual(item.actions, [], `${status}: nothing to retry`);
  }
  for (const hold of ["awaiting_worker", "evaluation_failed"] as const) {
    const item = itemFor(ebookSetSource, ebookSetRow("held", hold));
    assert.equal(item.state, expected[hold], hold);
    assert.deepEqual(item.facts, { kind: "ebook-set", status: "held", holdReason: hold }, `${hold}: held, with its reason`);
  }
  const failed = itemFor(ebookSetSource, ebookSetRow("held", "evaluation_failed", JSON.stringify({ error: "broken EPUB" })));
  assert.equal(failed.error, "broken EPUB");
  assert.deepEqual(failed.actions, ["retry"]);
  assert.deepEqual(itemFor(ebookSetSource, ebookSetRow("held", "awaiting_worker")).actions, ["retry"]);
  assert.deepEqual(itemFor(ebookSetSource, ebookSetRow("pending")).actions, []);
  const unknownHold = itemFor(ebookSetSource, ebookSetRow("held", "exploded"));
  assert.equal(unknownHold.state, "failed");
  assert.equal(unknownHold.error, `${UNKNOWN_STATUS} "exploded"`);
  assert.deepEqual(unknownHold.actions, [], "nothing to retry for a status outside the vocabulary");
});

const backupRow = (status: string, over: Partial<BackupRunRow> = {}): BackupRunRow => ({
  day: "2026-11-14", file: "daily-2026-11-14.db", status, bytes: status === "done" ? 25_300_000 : null, error: status === "failed" ? "Backup failed: disk I/O error" : null,
  started_at: NOW - 2 * MIN, finished_at: status === "running" ? null : NOW - MIN, updated_at: status === "running" ? NOW - 2 * MIN : NOW - MIN, ...over,
});
const backupActivity = (rows: { latest: BackupRunRow | null; doneDays: string[] }, now = NOW, pause: Record<string, { paused: boolean; locked: boolean }> = {}) =>
  buildActivity({ now, multiplier: 1, tracker: new ChangeTracker(), pause, snapshots: [{ source: backupSource, rows, probe: none }] });

test("daily backups: every status the backup runs store maps to its Activity state (#361)", () => {
  const expected = { running: "running", done: "done", failed: "failed" } satisfies Record<BackupRunStatus, ActivityState>;
  assert.deepEqual(Object.keys(expected).sort(), [...BACKUP_RUN_STATUSES].sort(), "the walk covers the whole vocabulary");
  for (const status of BACKUP_RUN_STATUSES) {
    const row = backupRow(status);
    const item = backupActivity({ latest: row, doneDays: status === "done" ? [row.day] : [] }).items[0];
    assert.equal(item.id, "backup:2026-11-14", status);
    assert.equal(item.processId, "backups", status);
    assert.equal(item.state, expected[status], status);
    assert.deepEqual(item.facts, { kind: "backup", status }, `${status}: the status word of the run`);
    assert.deepEqual(item.actions, [], `${status}: a backup offers no action on Activity`);
  }
  const unknown = backupActivity({ latest: backupRow("exploded"), doneDays: [] }).items[0];
  assert.equal(unknown.state, "failed");
  assert.equal(unknown.error, `${UNKNOWN_STATUS} "exploded"`);
});

const guideRow = (status: string, over: Partial<GuideActivityRow> = {}) => ({
  build_id: `gb-${status}`, ebook_edition_id: "eb", work_id: "work-1", title: "Book", status, is_active: 1, rebuild: 0, total_chunks: 8,
  completed_chunks: 2, entries: 12, error: null, created_at: NOW - 60 * MIN, updated_at: NOW - MIN, work: null, ...over,
});

test("Guide preparation: every status of a build maps to its Activity state and actions (#934)", () => {
  const expected = {
    queued: "queued", preparing: "running", stopped: "paused", failed: "failed", ready: "done", cancelled: "done",
  } satisfies Record<GuideJobStatus, ActivityState>;
  // Cancel while it waits or runs; Resume after the spend cap or the connection stopped it; Retry after a failure.
  const actions = {
    queued: ["cancel"], preparing: ["cancel"], stopped: ["resume", "cancel"], failed: ["retry", "cancel"], ready: [], cancelled: [],
  } satisfies Record<GuideJobStatus, ActivityItemAction[]>;
  assert.deepEqual(Object.keys(expected).sort(), [...GUIDE_JOB_STATUSES].sort(), "the walk covers the whole vocabulary");
  for (const status of GUIDE_JOB_STATUSES) {
    const item = itemFor(guideSource, guideRow(status));
    assert.equal(item.id, `guide:gb-${status}`, status);
    assert.equal(item.processId, "guide", status);
    assert.equal(item.state, expected[status], status);
    assert.deepEqual(item.facts, { kind: "guide", status, entries: 12, rebuild: false }, `${status}: the status word of the build`);
    assert.deepEqual(item.actions, actions[status], `${status}: the actions it offers`);
    assert.equal(item.progress, expected[status] === "running" || expected[status] === "paused" ? 0.25 : null, status);
  }
  const unknown = itemFor(guideSource, guideRow("exploded"));
  assert.equal(unknown.state, "failed");
  assert.equal(unknown.error, `${UNKNOWN_STATUS} "exploded"`);
  assert.deepEqual(unknown.actions, [], "a status outside the vocabulary offers nothing");
  assert.equal(itemFor(guideSource, guideRow("failed", { error: "The Guide model failed: The provider returned HTTP 500." })).error, "The Guide model failed: The provider returned HTTP 500.");
});

test("Guide preparation: a build that does not move is stuck after 15 minutes, but not while its loop is switched off (#934)", () => {
  const quiet = guideRow("preparing", { updated_at: NOW - 20 * MIN });
  const stuck = itemFor(guideSource, quiet);
  assert.equal(stuck.stuck?.reason, "No change for 20 min");
  assert.equal(stuck.attention, true);
  assert.equal(itemFor(guideSource, guideRow("preparing", { updated_at: NOW - 10 * MIN })).stuck, null);
  const held = buildActivity({
    now: NOW, multiplier: 1, tracker: new ChangeTracker(), pause: { guide: { paused: true, locked: false } },
    snapshots: [{ source: guideSource, rows: [quiet], probe: none }],
  });
  assert.equal(held.items[0].stuck, null, "switched off, it waits by design");
  assert.equal(held.processes.find((process) => process.id === "guide")?.paused, true);
});

test("daily backups: the process row shows the last run, its result and size, and the next run (#361)", () => {
  const process = (activity: ReturnType<typeof backupActivity>) => activity.processes.find((entry) => entry.id === "backups")!;
  const done = backupRow("done");
  const ok = backupActivity({ latest: done, doneDays: [done.day] });
  assert.equal(process(ok).notTracked, false);
  assert.equal(process(ok).pausable, true);
  assert.equal(process(ok).health, "ok");
  assert.equal(process(ok).reason, "Last run 14 Nov 11:59 UTC: succeeded, 25.3 MB · Next run 15 Nov 03:00 UTC");
  assert.equal(ok.items[0].detail, "daily-2026-11-14.db, 25.3 MB");
  assert.equal(ok.attention, 0);

  const at = Date.UTC(2026, 10, 15, 3, 10);
  const failedRow = backupRow("failed", { day: "2026-11-15", file: "daily-2026-11-15.db", started_at: at, finished_at: at, updated_at: at });
  const failed = backupActivity({ latest: failedRow, doneDays: [done.day] }, Date.UTC(2026, 10, 15, 4));
  assert.equal(process(failed).health, "degraded");
  assert.equal(process(failed).reason, "1 failed · Last run 15 Nov 03:10 UTC: failed · Next run within 10 minutes", "a failed day is retried at the next check");
  assert.equal(failed.items[0].state, "failed");
  assert.equal(failed.items[0].error, "Backup failed: disk I/O error", "the reason is shown on the failed run");
  assert.equal(failed.attention, 1, "a failed backup lights the Settings indicator");

  const none = backupActivity({ latest: null, doneDays: [] });
  assert.equal(process(none).reason, "No backup yet · Next run within 10 minutes");
  assert.deepEqual(none.items, []);

  const paused = backupActivity({ latest: done, doneDays: [done.day] }, NOW, { backups: { paused: true, locked: false } });
  assert.equal(process(paused).paused, true);
  assert.equal(process(paused).reason, "Last run 14 Nov 11:59 UTC: succeeded, 25.3 MB · Next run when resumed");

  const running = backupActivity({ latest: backupRow("running"), doneDays: [] });
  assert.equal(process(running).reason, "Running since 14 Nov 11:58 UTC · Next run 15 Nov 03:00 UTC");
  const stuck = backupActivity({ latest: backupRow("running"), doneDays: [] }, NOW + 40 * MIN);
  assert.equal(stuck.items[0].stuck?.reason, "No change for 42 min", "a backup running for over 30 minutes is stuck");
});

test("a stored status outside a source's vocabulary is failed with Unknown status, never running", () => {
  const cases: Array<[ActivitySource<unknown, unknown>, unknown]> = [
    [acquisitionSource, acquisitionRow("exploded")],
    [acquisitionSource, acquisitionRow("complete")],
    [serverCopySource, copyRow("exploded")],
    [seriesAcquisitionSource, seriesRow("error")],
    [alignmentSource, alignmentRow("exploded")],
    [ebookSetSource, ebookSetRow("exploded")],
  ];
  for (const [source, row] of cases) {
    const item = itemFor(source, row, NOW + 24 * 60 * MIN);
    assert.equal(item.state, "failed", item.id);
    assert.equal(item.error, `${UNKNOWN_STATUS} "${(row as { status?: string }).status ?? "exploded"}"`, item.id);
    assert.equal(item.stuck, null, `${item.id}: a failed item is not reported as stuck`);
  }
});

test("every loop has exactly one source and every kind is reported", () => {
  const kinds: Record<ActivityKind, true> = {
    acquisition: true, "server-copy": true, "series-acquisition": true, alignment: true, "ebook-set": true, backup: true, guide: true,
  };
  assert.deepEqual(ACTIVITY_SOURCES.map((source) => source.kind).sort(), Object.keys(kinds).sort());
  assert.deepEqual(ACTIVITY_SOURCES.map((source) => source.process.id).sort(), [...PAUSABLE_PROCESSES].sort());
});

test("Retry, Discard and Resume go to the source whose kind prefixes the item id", async () => {
  const calls: string[] = [];
  const fake = (kind: ActivityKind, withActions: boolean) => defineSource<never[]>({
    kind, process: { id: "alignment", label: kind }, stuckAfterMs: MIN, load: () => [], report: () => ({ drafts: [] }),
    ...(withActions ? {
      retry: async (id) => { calls.push(`${kind} retry ${id}`); return { ok: true }; },
      discard: async (id) => { calls.push(`${kind} discard ${id}`); return { ok: true, discarded: 0 }; },
      resume: async (id, context) => { calls.push(`${kind} resume ${id} by ${context.userId}`); return { ok: true }; },
    } : {}),
  });
  const app = Fastify();
  registerActivity(app, { requireAdmin: () => {} } as unknown as ActivityDeps, [fake("acquisition", false), fake("alignment", true)]);
  const post = (url: string, id: string) => app.inject({ method: "POST", url, payload: { id } });
  assert.equal((await post("/api/activity/items/retry", "alignment:job-1")).statusCode, 200);
  assert.equal((await post("/api/activity/items/discard", "alignment:job-2")).statusCode, 200);
  const refused = await post("/api/activity/items/retry", "acquisition:a");
  assert.equal(refused.statusCode, 400, "a source without the action refuses it");
  assert.equal(refused.json().message, "This item has no retry or discard yet.");
  assert.equal((await post("/api/activity/items/retry", "hardcover:status:1")).statusCode, 400, "no source of that kind (Hardcover's went with it, #721 part d)");
  const resumeRefused = await post("/api/activity/items/resume", "acquisition:a");
  assert.equal(resumeRefused.statusCode, 400, "a source without Resume refuses it (#515)");
  assert.equal(resumeRefused.json().message, "This item cannot be resumed.");
  assert.equal((await post("/api/activity/items/resume", "alignment:job-3")).statusCode, 200);
  assert.deepEqual(calls, ["alignment retry alignment:job-1", "alignment discard alignment:job-2", "alignment resume alignment:job-3 by 1"],
    "without a user on the request, the action is the first administrator's");
  await app.close();
});

const source = (path: string) => readFileSync(new URL(`../server/${path}`, import.meta.url), "utf8");
const runtimeImports = (text: string) =>
  [...text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^;]*?from\s+)?"([^"]+)"/gms)].map((match) => match[1]);

test("the Activity module holds no SQL against feature tables and no feature status words", () => {
  const activity = source("activity.ts");
  assert.doesNotMatch(activity, /\.prepare\(|\bSELECT\b|\bDELETE\b|\bFROM\s+\w+/);
  for (const table of ["acquisitions", "server_downloads", "series_acquisition_jobs", "alignment_jobs", "user_hardcover_"])
    assert.ok(!activity.includes(table), table);
  const words = [...ACQUISITION_STATUSES, ...SERVER_COPY_STATUSES, "pending", "searching", "copying", "processing", "cancelled", "ready", "partial", "error", "waiting", "failing"]
    .filter((word) => !["queued", "paused", "failed", "done"].includes(word)); // the Activity states themselves
  for (const word of new Set(words)) assert.ok(!activity.includes(`"${word}"`), `status word "${word}" in activity.ts`);
});

test("the pause switches import no feature, and the Activity modules do not open the database on import", () => {
  assert.deepEqual(runtimeImports(source("activity-pause.ts")).sort(), ["./activity-pause-model.ts", "./activity-pause-model.ts", "./db.ts"]);
  assert.deepEqual(runtimeImports(source("activity-pause-model.ts")), []);
  for (const file of ["activity.ts", "activity-source.ts", "activity-sources.ts", "acquisitions-activity.ts", "downloads-activity.ts",
    "series-acquisition-activity.ts", "alignment-activity.ts", "ebook-set-activity.ts", "backups-activity.ts"]) {
    const imports = runtimeImports(source(file));
    assert.ok(imports.every((path) => path === "./activity-source.ts" || path === "./activity-pause-model.ts" || path === "./activity-sources.ts"
      || /^\.\/[a-z-]+-activity\.ts$/.test(path) || path === "fastify" || path === "./backup-schedule.ts" || path === "./work-cover.ts" || path === "./work-files.ts" || path === "./series-queue-order.ts" || path === "./ebook-chosen.ts" || path === "../src/reading-types.ts" || path === "../src/types.ts"),
      `${file} imports ${imports.join(", ")}`);
  }
  assert.deepEqual(runtimeImports(source("backup-schedule.ts")), [], "the backup rules are pure");
  // The cover rule takes the database it is given (#514): it opens none, so the sources stay free of the database.
  // It reads a sample book's cover as no cover with the pure rule of src/types.ts (#763), which opens nothing either.
  assert.deepEqual(runtimeImports(source("work-cover.ts")), ["./placeholder-edition.ts", "../src/types.ts"]);
  assert.deepEqual(runtimeImports(source("placeholder-edition.ts")), []);
  // Whether a work has a series search's file by now (#717) also takes the database it is given.
  assert.deepEqual(runtimeImports(source("work-files.ts")), ["node:fs", "./work-media-derivation.ts"]);
  assert.deepEqual(runtimeImports(source("work-media-derivation.ts")), ["./acquisition-vocabulary.ts", "./placeholder-edition.ts"]);
  assert.deepEqual(runtimeImports(source("acquisition-vocabulary.ts")), []);
  // The read-editions rule (#718) takes the database it is given as well.
  assert.deepEqual(runtimeImports(source("ebook-chosen.ts")), []);
  // The series queue's order (#898) is pure as well.
  assert.deepEqual(runtimeImports(source("series-queue-order.ts")), []);
});

// Series acquisition reads its vocabulary from the CHECK constraint of a real database built here.
const temp = mkdtempSync(join(tmpdir(), "sonder-activity-sources-"));
after(() => rmSync(temp, { recursive: true, force: true }));

test("series acquisition: every status the CHECK constraint allows maps to its Activity state; failed shows its error (#397)", async () => {
  process.env.DATA_DIR = join(temp, "db");
  process.env.MEDIA_ROOT = join(temp, "media");
  process.env.REQUIRE_MEDIA_MOUNT = "false";
  const { sqlite } = await import("../server/db.ts");
  const table = (sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = 'series_acquisition_jobs'").get() as { sql: string }).sql;
  const check = /status TEXT NOT NULL CHECK\(status IN \(([^)]*)\)\)/.exec(table);
  assert.ok(check, table);
  const allowed = check[1].split(",").map((value) => value.trim().replace(/^'|'$/g, ""));
  const expected = { pending: "queued", searching: "running", done: "done", failed: "failed" } satisfies Record<SeriesAcquisitionJobStatus, ActivityState>;
  assert.deepEqual([...allowed].sort(), Object.keys(expected).sort(), "the walk covers what the table allows");

  sqlite.prepare("INSERT INTO series_catalogue(id,name,author,book_count) VALUES(7,'Ender','Card',4)").run();
  allowed.forEach((status, index) => {
    sqlite.prepare("INSERT INTO works(id,title,author,description,genre,year) VALUES(?,?,'Card','','',2000)").run(`w-${status}`, `Volume ${index + 1}`);
    sqlite.prepare("INSERT INTO series_acquisition_jobs(id,user_id,series_id,book_id,work_id,kind,status,error,updated_at) VALUES(?,1,7,?,?,'audio',?,?,?)")
      .run(`job-${status}`, String(index), `w-${status}`, status, status === "failed" ? "No release found" : null, NOW - 60 * MIN);
  });
  const deps = { sqlite, getSetting: () => undefined, pauseState: () => ({}), now: () => NOW } as unknown as ActivityDeps;
  const activity = await collectActivity(deps, { probes: false }, [seriesAcquisitionSource]);
  const byStatus = Object.fromEntries(activity.items.map((item) => [item.id.replace("series-acquisition:job-", ""), item]));
  for (const status of allowed) {
    assert.equal(byStatus[status].state, expected[status as SeriesAcquisitionJobStatus], status);
    assert.deepEqual(byStatus[status].facts, {
      kind: "series-acquisition", status, search: "audiobook", place: status === "pending" ? 2 : null, retryAt: null,
      // The series and its book (#898): the row opens the Series page at the book.
      seriesId: "7", seriesBookId: String(allowed.indexOf(status)),
    }, `${status}: the job's status word and kind; the waiting one is 2nd in line behind the search running now`);
    // Retry for a search that failed (#717), as the Series page offers it; nothing else to act on.
    assert.deepEqual(byStatus[status].actions, status === "failed" ? ["retry"] : [], `${status}: the actions it offers`);
  }
  assert.equal(byStatus.failed.error, "No release found", "the job's error text is shown");
  assert.equal(byStatus.failed.stuck, null, "an hour after it failed, a failed job is not stuck");
  assert.equal(byStatus.searching.stuck?.reason, "No change for 60 min", "a search that stopped changing still is");
  const loop = activity.processes.find((process) => process.id === "series-acquisition")!;
  assert.equal(loop.counts.failed, 1);
  assert.equal(loop.reason, "1 failed, 1 stuck");
});

test("series acquisition: a skip for missing permission and a manual takeover are done, not failed", async () => {
  const { SERIES_ACQUISITION_CANCELLED_ERROR } = await import("../server/series-acquisition.ts");
  const { SERIES_EXPECTED_OUTCOMES } = await import("../server/series-acquisition-activity.ts");
  assert.ok(SERIES_EXPECTED_OUTCOMES[SERIES_ACQUISITION_CANCELLED_ERROR], "the cancel code the feature writes is covered");
  assert.ok(SERIES_EXPECTED_OUTCOMES.no_permission);
  const { drafts } = seriesAcquisitionSource.report([
    seriesRow("failed", "no_permission"), seriesRow("failed", SERIES_ACQUISITION_CANCELLED_ERROR), seriesRow("failed", "No release found"),
  ] as never, undefined as never, undefined as never);
  assert.deepEqual(drafts.map((draft) => [draft.state, draft.error]), [["done", null], ["done", null], ["failed", "No release found"]]);
  assert.match(drafts[0].detail ?? "", /skipped, no permission/);
  assert.match(drafts[1].detail ?? "", /manual choice/);
});
