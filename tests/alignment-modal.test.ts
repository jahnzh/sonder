// End-to-end routing, budget, cloud worker lifecycle, and recovery tests for Modal fallback (#1001).
// Uses real SQLite, in-process fake local pool workers (wsl GPU + lisa CPU), and a deterministic fake ModalTransport.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { tempDir } from "./temp-dir.ts";
import { readerFixture } from "./reader-fixture.ts";
import { fakeBookWorkers, type FakeBookPool } from "./fake-book-worker.ts";
import type { ModalSandboxHandle, ModalTransport } from "../server/alignment-modal.ts";

const temp = tempDir("sonder-modal-fallback-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";
process.env.ALIGNMENT_WORKER_TOKEN = "test-token";
process.env.ALIGNMENT_POOL_ENABLED = "1";
process.env.ALIGNMENT_BOOK_JOBS = "1";
mkdirSync(process.env.MEDIA_ROOT, { recursive: true });
const ebookPath = join(process.env.MEDIA_ROOT, "book.epub");
writeFileSync(
  ebookPath,
  await readerFixture({
    bodies: [
      "<p>The first story was about the girl and the rabbit, and she had the book with her. Another day the rabbit said that she would find the garden with her sister and they were happy.</p>",
      "<p>The middle story was about the garden and the flowers that she had found there. The last story was about her sister and the rabbit, who said that they would go home together.</p>",
    ],
  }),
);

const { db, sqlite } = await import("../server/db.ts");
const schema = await import("../server/schema.ts");
const alignment = await import("../server/alignment.ts");
const {
  createAlignment,
  alignmentJob,
  processAlignments,
  stopAlignments,
  resetAlignmentRunnerForTests,
  alignmentSchedulerForTests,
} = alignment;
const transition = await import("../server/alignment-transitions.ts");
const {
  getAlignmentPoolCoordinator,
  resetAlignmentPoolCoordinator,
  setAlignmentPoolDepsForTests,
  setDisabledHostCheck,
} = await import("../server/alignment-pool.ts");
const { BOOK_ENGINE } = await import("../server/alignment-engine.ts");
const { setBookJobClockForTests } = await import("../server/alignment-book-job.ts");
const { createCtcProbeSession } = await import("../server/ebook-set-ctc-session.ts");
const {
  getModalFallbackStatus,
  runModalBookJob,
  reapOrphanModalRuns,
  resetModalStatusCache,
  setModalClockForTests,
  setModalTransportForTests,
} = await import("../server/alignment-modal.ts");
const { listOpenModalRuns, readModalLedgerSummary } = await import("../server/alignment-modal-budget.ts");

db.insert(schema.works).values({ id: "modal-work", title: "Book", author: "Author", description: "", genre: "", year: 2026 }).run();
db.insert(schema.ebookEditions).values({ id: "modal-ebook", workId: "modal-work", format: "epub", source: ebookPath }).run();

let fake: FakeBookPool;
let n = 0;
let now = Date.UTC(2026, 11, 15, 14, 0, 0);

const testClock = {
  now: () => now,
  sleep: async (ms: number) => {
    now += ms;
    await new Promise((resolve) => setTimeout(resolve, 2));
  },
};
setBookJobClockForTests(testClock);
setModalClockForTests(testClock, 5_000);

type FakeModalSandbox = {
  id: string;
  uploads: { localPath: string; remotePath: string }[];
  writes: Record<string, string>;
  terminated: boolean;
  pollStep: number;
  stages: string[];
  exitCode: number | null;
  holdAtStage?: string;
  failMessage?: string;
  resultEngine?: string;
  corruptResult?: boolean;
  onPoll?: (sb: FakeModalSandbox) => void | Promise<void>;
  onUpload?: (sb: FakeModalSandbox) => void | Promise<void>;
  handle: ModalSandboxHandle;
};

class FakeModalController {
  workspace = "sonder-starter";
  meteredCostUsd = 2.5;
  billedCostUsd = 0;
  billingError: Error | null = null;
  createError: Error | null = null;
  billingCalls = 0;
  createCalls = 0;
  connectCalls = 0;
  omitSparseStats = false;
  onReadResult?: () => void;
  editIntervals?: (rows: { paragraphId: string; section: number; trackId: string; start: number; end: number }[]) => void;
  lastCreateInput: { imageId: string | null; command: string[]; tags: Record<string, string> } | null = null;
  sandboxes = new Map<string, FakeModalSandbox>();
  nextOptions: Partial<Pick<FakeModalSandbox, "stages" | "holdAtStage" | "failMessage" | "resultEngine" | "corruptResult" | "onPoll" | "onUpload">> = {};

  transport(): ModalTransport {
    return {
      fetchBillingSummary: async (_config, ts) => {
        this.billingCalls++;
        if (this.billingError) throw this.billingError;
        return {
          workspace: this.workspace,
          meteredCostUsd: this.meteredCostUsd,
          billedCostUsd: this.billedCostUsd,
          checkedAt: ts,
        };
      },
      createSandbox: async (input) => {
        this.createCalls++;
        this.lastCreateInput = { imageId: input.imageId, command: input.command, tags: input.tags };
        if (this.createError) throw this.createError;
        const id = `sb-fake-${this.createCalls}`;
        const opts = { ...this.nextOptions };
        this.nextOptions = {};
        const sb = this.makeSandbox(id, opts);
        this.sandboxes.set(id, sb);
        return sb.handle;
      },
      connectSandbox: async (_config, sandboxId) => {
        this.connectCalls++;
        const sb = this.sandboxes.get(sandboxId);
        if (!sb) throw new Error(`Sandbox ${sandboxId} not found`);
        return sb.handle;
      },
    };
  }

  private makeSandbox(
    id: string,
    opts: Partial<Pick<FakeModalSandbox, "stages" | "holdAtStage" | "failMessage" | "resultEngine" | "corruptResult" | "onPoll" | "onUpload">>,
  ): FakeModalSandbox {
    const sb: FakeModalSandbox = {
      id,
      uploads: [],
      writes: {},
      terminated: false,
      pollStep: 0,
      stages: opts.stages ?? ["decoding", "encoding", "aligning", "done"],
      exitCode: null,
      holdAtStage: opts.holdAtStage,
      failMessage: opts.failMessage,
      resultEngine: opts.resultEngine,
      corruptResult: opts.corruptResult,
      onPoll: opts.onPoll,
      onUpload: opts.onUpload,
      handle: null as unknown as ModalSandboxHandle,
    };
    sb.handle = {
      sandboxId: id,
      async copyFromLocal(localPath, remotePath) {
        await sb.onUpload?.(sb);
        sb.uploads.push({ localPath, remotePath });
      },
      async writeText(remotePath, content) {
        sb.writes[remotePath] = content;
      },
      async readText(remotePath) {
        if (remotePath === "/tmp/sonder-job/request.json") return sb.writes[remotePath];
        if (remotePath !== "/tmp/sonder-job/status.json") throw new Error(`ENOENT ${remotePath}`);
        const req = JSON.parse(sb.writes["/tmp/sonder-job/request.json"] || "{}");
        await sb.onPoll?.(sb);
        const stage = sb.stages[Math.min(sb.pollStep, sb.stages.length - 1)];
        if (sb.failMessage && stage === "encoding") {
          return JSON.stringify({ jobId: req.jobId, engine: BOOK_ENGINE, state: "failed", error: sb.failMessage });
        }
        if (stage !== sb.holdAtStage && sb.pollStep < sb.stages.length - 1) {
          sb.pollStep++;
        }
        return JSON.stringify({
          jobId: req.jobId,
          engine: BOOK_ENGINE,
          state: stage,
          progress: { tracksTotal: 1, tracksDecoded: 1, tracksEncoded: stage === "done" ? 1 : 0 },
          stageTimings: { encode: 2.1, align: 0.4 },
        });
      },
      async readBytes(remotePath) {
        if (remotePath !== "/tmp/sonder-job/result.json.gz") throw new Error(`ENOENT ${remotePath}`);
        modalCtrl.onReadResult?.();
        if (sb.corruptResult) return Buffer.from("not-json");
        const req = JSON.parse(sb.writes["/tmp/sonder-job/request.json"] || "{}");
        const intervals = (req.sentences as { id: string; section: number }[]).map((s, idx) => ({
          paragraphId: s.id,
          section: s.section,
          trackId: req.tracks[0].id,
          start: idx * 5,
          end: idx * 5 + 4,
          confidence: 0.85,
        }));
        modalCtrl.editIntervals?.(intervals);
        const payload = {
          jobId: req.jobId,
          recordingId: req.recordingId,
          audioFingerprint: req.audioFingerprint,
          stats: req.sparseSync && !modalCtrl.omitSparseStats ? {
            sparse: true, model: "wav2vec2-base-cuda", language: "en", clips: 10, candidateClips: 20,
            located: 8, retries: 0, audioSeconds: 400, recognizedSeconds: 60,
          } : undefined,
          engine: sb.resultEngine ?? BOOK_ENGINE,
          outcome: "mapped",
          intervals,
          stageTimings: { decode: 1.0, encode: 2.1, align: 0.4, finish: 0.1 },
          encode: { gpuUtilization: 84 },
        };
        return gzipSync(Buffer.from(JSON.stringify(payload)));
      },
      async poll() {
        return sb.exitCode;
      },
      async terminate() {
        sb.terminated = true;
        sb.exitCode = 0;
      },
    };
    return sb;
  }
}

let modalCtrl: FakeModalController;

function setModalEnv(enabled: boolean, overrides: Record<string, string | undefined> = {}) {
  const keys = [
    "ALIGNMENT_MODAL_ENABLED",
    "ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED",
    "ALIGNMENT_MODAL_WORKSPACE",
    "ALIGNMENT_MODAL_MONTHLY_CAP_USD",
    "ALIGNMENT_MODAL_TIMEOUT_SECONDS",
    "ALIGNMENT_MODAL_MAX_CONCURRENT",
    "ALIGNMENT_MODAL_MAX_UPLOAD_MIB",
    "ALIGNMENT_MODAL_GPU",
    "MODAL_TOKEN_ID",
    "MODAL_TOKEN_SECRET",
  ];
  for (const key of keys) delete process.env[key];
  if (enabled) {
    process.env.ALIGNMENT_MODAL_ENABLED = "1";
    process.env.ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED = "1";
    process.env.ALIGNMENT_MODAL_WORKSPACE = "sonder-starter";
    process.env.MODAL_TOKEN_ID = "ak-test";
    process.env.MODAL_TOKEN_SECRET = "as-test";
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetModalStatusCache();
}

function makeRecording(bytes = 1024, duration = 400) {
  const i = ++n;
  const audio = join(process.env.MEDIA_ROOT!, `audio-${i}.mp3`);
  writeFileSync(audio, Buffer.alloc(bytes, 0x41));
  db.insert(schema.editions).values({ id: `modal-ed-${i}`, workId: "modal-work", cover: "", narrator: "", rating: 0, sourceLabel: "", language: "en" }).run();
  db.insert(schema.recordings).values({ id: `modal-rec-${i}`, editionId: `modal-ed-${i}` }).run();
  db.insert(schema.tracks).values({ id: `modal-trk-${i}`, recordingId: `modal-rec-${i}`, title: "Part 1", index: 0, duration, chapters: [], source: audio, sourceType: "local" }).run();
  return { recordingId: `modal-rec-${i}`, trackId: `modal-trk-${i}`, audio };
}

async function waitSchedulerIdle() {
  for (let i = 0; i < 400 && alignmentSchedulerForTests().running().length > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function settled(id: string, statuses = ["partial", "ready", "error", "cancelled", "paused"]) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const job = alignmentJob(id);
    if (statuses.includes(job.status) && !alignmentSchedulerForTests().running().includes(id)) return job;
    await processAlignments();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`job ${id} did not settle (status=${alignmentJob(id).status})`);
}

const selector = join(process.env.DATA_DIR!, "worker-releases", "modal.json");
function selectImage(sparseSync: string | null = "adaptive-en-v1") {
  mkdirSync(join(process.env.DATA_DIR!, "worker-releases"), { recursive: true });
  writeFileSync(selector, JSON.stringify({ current: {
    workspace: "sonder-starter", environment: "", app: "sonder-alignment", protocol: 1,
    revision: "a".repeat(40), manifest: "b".repeat(64), imageId: "im-Sparse", sparseSync,
  } }));
}

beforeEach(async () => {
  rmSync(selector, { force: true });
  delete process.env.ALIGNMENT_SPARSE_SYNC;
  stopAlignments();
  await waitSchedulerIdle();
  sqlite.exec("DELETE FROM alignment_jobs; DELETE FROM alignment_modal_runs;");
  resetAlignmentRunnerForTests({ restart: true });
  await fake?.close();
  fake = await fakeBookWorkers(join(temp, `hosts-${++n}`));
  resetAlignmentPoolCoordinator(fake.poolHosts(["wsl", "lisa"]));
  setAlignmentPoolDepsForTests(fake.deps);
  modalCtrl = new FakeModalController();
  setModalTransportForTests(modalCtrl.transport());
  setModalEnv(false);
  setDisabledHostCheck(null);
  now = Date.UTC(2026, 11, 15, 14, 0, 0);
});

after(async () => {
  delete process.env.ALIGNMENT_SPARSE_SYNC;
  stopAlignments();
  await waitSchedulerIdle();
  await fake?.close();
  setDisabledHostCheck(null);
  setModalTransportForTests(null);
  setModalClockForTests(null);
  setBookJobClockForTests(null);
  setModalEnv(false);
  sqlite.close();
});

test("prefers local GPU when healthy and waits when local GPU is busy without calling Modal", async () => {
  setModalEnv(true);
  const rec1 = makeRecording();
  const job1 = await createAlignment("modal-ebook", rec1.recordingId, undefined, "anchored");
  const done1 = await settled(job1.id);
  assert.equal(done1.status, "partial");
  assert.equal(done1.bookJob?.hostId, "wsl");
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);

  // When local GPU is healthy and busy, whole-book job requeues to wait for local GPU (no Modal, no lisa CPU).
  fake.hosts.wsl.busy = true;
  const rec2 = makeRecording();
  const job2 = await createAlignment("modal-ebook", rec2.recordingId, undefined, "anchored");
  await processAlignments();
  const waiting = alignmentJob(job2.id);
  assert.equal(waiting.status, "queued");
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
  assert.equal(fake.hosts.lisa.starts.length, 0);
});

test("uses Modal GPU when local GPU is offline before local CPU, validates result, and terminates sandbox", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  const done = await settled(job.id);

  assert.equal(done.status, "partial");
  assert.equal(done.outcome, "mapped");
  assert.equal(done.engine, BOOK_ENGINE);
  assert.equal(done.bookJob?.hostId, "modal");
  assert.ok(done.intervals.length >= 2);
  assert.equal(modalCtrl.billingCalls, 1);
  assert.equal(modalCtrl.createCalls, 1);
  assert.equal(fake.hosts.lisa.starts.length, 0, "local CPU must not be used when Modal succeeds");

  const sb = modalCtrl.sandboxes.get("sb-fake-1")!;
  assert.equal(sb.uploads.length, 1);
  assert.equal(JSON.parse(sb.writes["/tmp/sonder-job/request.json"]).sparseSync, undefined);
  assert.equal(sb.writes["/tmp/sonder-job/start.ready"], "1");
  assert.equal(sb.writes["/tmp/sonder-job/ack"], "1");
  assert.equal(sb.terminated, true);
  const waitIdx = modalCtrl.lastCreateInput?.command.indexOf("--wait-start-seconds") ?? -1;
  assert.ok(waitIdx > 0, "runner command must include --wait-start-seconds");
  assert.equal(modalCtrl.lastCreateInput?.command[waitIdx + 1], "540");
  assert.equal(listOpenModalRuns().length, 0);
});

test("dense rollback keeps Modal eligibility for short English-tagged text", async () => {
  delete process.env.ALIGNMENT_SPARSE_SYNC;
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const id = `modal-short-${++n}`;
  const path = join(process.env.MEDIA_ROOT!, `${id}.epub`);
  writeFileSync(path, await readerFixture({ language: "en", bodies: ["<p>A short story.</p>", "<p>The end.</p>"] }));
  db.insert(schema.ebookEditions).values({ id, workId: "modal-work", format: "epub", source: path }).run();
  const job = await createAlignment(id, makeRecording().recordingId, undefined, "anchored");
  assert.equal((await settled(job.id)).bookJob?.hostId, "modal");
  assert.equal(modalCtrl.billingCalls, 1);
  assert.equal(modalCtrl.createCalls, 1);
});

test("verified sparse English keeps the guarded Modal fallback and billed spend still forces local CPU", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const first = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  assert.equal((await settled(first.id)).bookJob?.hostId, "modal");
  assert.equal(modalCtrl.createCalls, 1);
  const request = JSON.parse(modalCtrl.sandboxes.get("sb-fake-1")!.writes["/tmp/sonder-job/request.json"]);
  assert.equal(request.language, "eng");
  assert.equal(request.sparseSync, true);
  assert.equal(modalCtrl.lastCreateInput?.imageId, "im-Sparse");
  assert.equal((await settled(first.id)).sparseResult?.candidateClips, 20);

  modalCtrl.billedCostUsd = 0.02;
  const second = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const done = await settled(second.id);
  assert.equal(done.bookJob?.hostId, "lisa");
  assert.match(done.poolErrors?.modal ?? "", /non-zero net billed/i);
  assert.equal(modalCtrl.createCalls, 1, "billed spend never starts another sandbox");
});

test("sparse skips bootstrap and incompatible images before billing or reservation", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  for (const capability of [undefined, null, "unknown"]) {
    if (capability !== undefined) selectImage(capability);
    const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
    assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
  }
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
  assert.equal(sqlite.prepare("SELECT 1 FROM alignment_modal_runs").get(), undefined);
  assert.ok(fake.hosts.lisa.starts.every((req) => req.sparseSync));
});

test("a dense reply to a sparse job is closed and retried locally", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  modalCtrl.omitSparseStats = true;
  const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const done = await settled(job.id);
  assert.equal(done.bookJob?.hostId, "lisa");
  assert.match(done.poolErrors?.modal ?? "", /adaptive English sparse/);
  assert.equal(fake.hosts.lisa.starts[0].sparseSync, true);
  assert.ok(modalCtrl.sandboxes.get("sb-fake-1")!.terminated);
  assert.equal(listOpenModalRuns().length, 0);
});

test("only explicit English recording metadata qualifies, never a lossy release link", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  for (const [edition, link, tag, host] of [
    [null, null, null, "lisa"], [null, "length", "english", "lisa"], [null, "manual", "und", "lisa"],
    ["de", "asin", "en", "lisa"], ["en", "manual", "zh", "lisa"],
    [null, "manual", "english", "lisa"], [null, "asin", "en-US", "lisa"],
    ["en-de", null, null, "lisa"], ["en-US, German", null, null, "lisa"], ["und", "manual", "en", "lisa"],
    ["en", "asin", null, "lisa"], ["en", "manual", "en-zh", "lisa"],
    ["English", null, null, "modal"], ["en-US", null, null, "modal"],
  ] as const) {
    const { recordingId } = makeRecording();
    sqlite.prepare("UPDATE audio_editions SET language=? WHERE id=(SELECT edition_id FROM recordings WHERE id=?)")
      .run(edition, recordingId);
    if (link) sqlite.prepare(`INSERT INTO recording_release_links
      (recording_id, book_id, release_id, language, matched_by, linked_at) VALUES (?, 'book', 'release', ?, ?, 1)`)
      .run(recordingId, tag, link);
    const job = await createAlignment("modal-ebook", recordingId, undefined, "anchored");
    assert.equal((await settled(job.id)).bookJob?.hostId, host);
  }
  assert.equal(modalCtrl.billingCalls, 2);
});

test("pack and shared edition tags cannot identify an individual recording language", async () => {
  setModalEnv(true);
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  fake.hosts.wsl.down = true;
  const pack = makeRecording();
  const shared = makeRecording();
  sqlite.exec(`INSERT INTO acquisitions(id,hash,magnet,backend,title,author,cover,status,created_at,updated_at)
    VALUES ('pack','pack','','local','B012345678 B098765432','','','ready',1,1)`);
  sqlite.prepare(`INSERT INTO acquisition_works(acquisition_id,work_id,title,book_id,updated_at)
    SELECT 'pack','modal-work','part',edition_id,1 FROM recordings WHERE id=?`).run(pack.recordingId);
  sqlite.prepare("INSERT INTO recordings SELECT 'other',edition_id FROM recordings WHERE id=?").run(shared.recordingId);
  for (const { recordingId } of [pack, shared]) {
    const job = await createAlignment("modal-ebook", recordingId, undefined, "anchored");
    assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
  }
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
});

test("dense jobs also require known English audio before upload", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const { recordingId } = makeRecording();
  sqlite.prepare("UPDATE audio_editions SET language=NULL WHERE id=(SELECT edition_id FROM recordings WHERE id=?)")
    .run(recordingId);
  const job = await createAlignment("modal-ebook", recordingId, undefined, "anchored");
  assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
});

test("invalid sparse maps never get acknowledged or published", async () => {
  setModalEnv(true);
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  fake.hosts.wsl.down = true;
  const invalid: NonNullable<FakeModalController["editIntervals"]>[] = [
    rows => rows.splice(0),
    rows => { rows[0].paragraphId = "foreign"; },
    rows => { rows[0].section += 1; },
    rows => { rows[0].trackId = "foreign"; },
    rows => rows.push(rows[0]),
    rows => { rows[0].start = rows[0].end; },
    rows => { rows[0].start = -1; },
    rows => { rows[0].end = 400.001; },
  ];
  for (const edit of invalid) {
    modalCtrl.editIntervals = edit;
    const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
    const done = await settled(job.id);
    assert.equal(done.bookJob?.hostId, "lisa");
    assert.match(done.poolErrors?.modal ?? "", /result:/);
    const sb = modalCtrl.sandboxes.get("sb-fake-" + modalCtrl.createCalls)!;
    assert.equal(sb.writes["/tmp/sonder-job/ack"], undefined);
    assert.equal(sb.terminated, true);
  }
  assert.equal(modalCtrl.createCalls, invalid.length);
  assert.equal(listOpenModalRuns().length, 0);
  assert.equal(sqlite.prepare("SELECT 1 FROM alignment_modal_runs WHERE status='done'").get(), undefined);
});

for (const mode of ["partial", "legacy done", "invalid"] as const) test(`restart during sparse result fetch handles ${mode}`, async () => {
  setModalEnv(true);
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  fake.hosts.wsl.down = true;
  modalCtrl.nextOptions = { stages: ["done"] };
  modalCtrl.onReadResult = () => stopAlignments();
  const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  await processAlignments();
  await waitSchedulerIdle();
  const sb = modalCtrl.sandboxes.get("sb-fake-1")!;
  assert.equal(sb.writes["/tmp/sonder-job/ack"], undefined);
  assert.equal(sb.terminated, false);
  assert.equal(listOpenModalRuns().length, 1);
  assert.notEqual(alignmentJob(job.id).bookJob?.state, "done");
  if (mode === "legacy done") {
    const current = alignmentJob(job.id);
    current.bookJob!.state = "done";
    transition.progress(current);
  }
  assert.deepEqual(await reapOrphanModalRuns(), { kept: 1, reaped: 0 });
  modalCtrl.onReadResult = undefined;
  modalCtrl.editIntervals = rows => {
    rows.splice(1);
    rows[0].end = mode === "invalid" ? 401 : 400;
  };
  let statusAtAck: string | undefined;
  const write = sb.handle.writeText;
  sb.handle.writeText = async (path, value) => {
    if (path.endsWith("/ack")) statusAtAck = alignmentJob(job.id).status;
    await write(path, value);
  };
  resetAlignmentRunnerForTests({ restart: true });
  const done = await settled(job.id);
  assert.equal(modalCtrl.createCalls, 1);
  assert.equal(modalCtrl.billingCalls, 1);
  assert.equal(modalCtrl.connectCalls, 1);
  assert.equal(listOpenModalRuns().length, 0);
  assert.equal(sb.terminated, true);
  assert.equal(statusAtAck, mode === "invalid" ? undefined : "partial");
  assert.equal(done.bookJob?.hostId, mode === "invalid" ? "lisa" : "modal");
  assert.equal(fake.hosts.lisa.starts.length, mode === "invalid" ? 1 : 0);
  if (mode !== "invalid") assert.equal(done.intervals.length, 1);
});

test("verified sparse English can use Modal after a local GPU failure", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  setModalEnv(true);
  fake.hosts.wsl.failAt = { stage: "encoding", error: "CUDA failure" };
  const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  assert.equal((await settled(job.id)).bookJob?.hostId, "modal");
  assert.equal(fake.hosts.wsl.starts.length, 1);
  assert.equal(fake.hosts.lisa.starts.length, 0);
  assert.equal(modalCtrl.createCalls, 1);
});

test("English-tagged German and Mandarin bypass the English-only Modal image", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const texts = [
    "Der Mann war in der Stadt und die Frau hatte das Buch, das sie nicht lesen konnte. ".repeat(10),
    "他在那里的时候看见一个人走过来对他说今天我们一起回家吧。".repeat(10),
    "The girl and the rabbit were in the garden and she had the book with her. ".repeat(25) +
      "Der Mann war in der Stadt und die Frau hatte das Buch, das sie nicht lesen konnte. ".repeat(50),
  ];
  for (const [index, text] of texts.entries()) {
    fake.hosts.wsl.down = index < 2;
    fake.hosts.wsl.failAt = index === 2 ? { stage: "encoding", error: "CUDA failure" } : null;
    const id = `modal-mislabelled-${++n}`;
    const path = join(process.env.MEDIA_ROOT!, `${id}.epub`);
    writeFileSync(path, await readerFixture({ language: "en", bodies: [`<p>${text}</p>`, `<p>${text}</p>`] }));
    db.insert(schema.ebookEditions).values({ id, workId: "modal-work", format: "epub", source: path }).run();
    const job = await createAlignment(id, makeRecording().recordingId, undefined, "anchored");
    assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
  }
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
  assert.equal(fake.hosts.wsl.starts.length, 1);
  assert.equal(fake.hosts.lisa.starts.length, 3);
  assert.ok(fake.hosts.lisa.starts.every((request) => request.sparseSync === true));
});

test("non-English audio metadata bypasses Modal even when the ebook text is English", async () => {
  process.env.ALIGNMENT_SPARSE_SYNC = "1";
  selectImage();
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  for (const language of ["de", "zh"]) {
    const rec = makeRecording();
    const row = db.select().from(schema.recordings).where(eq(schema.recordings.id, rec.recordingId)).get()!;
    db.update(schema.editions).set({ language }).where(eq(schema.editions.id, row.editionId)).run();
    const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
    assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
  }
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
});

test("falls over from failed local GPU to Modal GPU before local CPU", async () => {
  setModalEnv(true);
  fake.hosts.wsl.failAt = { stage: "encoding", error: "CUDA OOM" };
  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  const done = await settled(job.id);

  assert.equal(done.status, "partial");
  assert.equal(done.bookJob?.hostId, "modal");
  assert.equal(fake.hosts.wsl.starts.length, 1);
  assert.equal(modalCtrl.createCalls, 1);
  assert.equal(fake.hosts.lisa.starts.length, 0);
});

test("preserves local CPU fallback on Modal unconfigured, billing error, non-zero billedCost, exhausted budget, or cloud failure", async () => {
  fake.hosts.wsl.down = true;

  // 1. Default OFF -> goes directly to lisa CPU
  setModalEnv(false);
  const jOff = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  assert.equal((await settled(jOff.id)).bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.createCalls, 0);

  // 2. Enabled without zero-net-spend confirmation -> fail closed -> lisa CPU
  setModalEnv(true, { ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED: undefined });
  const jUnconf = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const dUnconf = await settled(jUnconf.id);
  assert.equal(dUnconf.bookJob?.hostId, "lisa");
  assert.match(dUnconf.poolErrors?.modal ?? "", /zero net spend/i);
  assert.equal(modalCtrl.createCalls, 0);

  // 3. Billing summary RPC fails -> fail closed -> lisa CPU
  setModalEnv(true);
  modalCtrl.billingError = new Error("gRPC unavailable");
  const jBillErr = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const dBillErr = await settled(jBillErr.id);
  assert.equal(dBillErr.bookJob?.hostId, "lisa");
  assert.match(dBillErr.poolErrors?.modal ?? "", /billing/i);
  assert.equal(modalCtrl.createCalls, 0);
  modalCtrl.billingError = null;

  // 4. Non-zero billedCost -> hard stop -> lisa CPU
  modalCtrl.billedCostUsd = 0.02;
  const jBilled = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const dBilled = await settled(jBilled.id);
  assert.equal(dBilled.bookJob?.hostId, "lisa");
  assert.match(dBilled.poolErrors?.modal ?? "", /non-zero net billed/i);
  assert.equal(modalCtrl.createCalls, 0);
  modalCtrl.billedCostUsd = 0;

  // 5. Budget exhausted -> lisa CPU
  modalCtrl.meteredCostUsd = 19.9;
  const jExhaust = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const dExhaust = await settled(jExhaust.id);
  assert.equal(dExhaust.bookJob?.hostId, "lisa");
  assert.match(dExhaust.poolErrors?.modal ?? "", /budget reached/i);
  assert.equal(modalCtrl.createCalls, 0);
  modalCtrl.meteredCostUsd = 1.0;

  // 6. Modal worker fails mid-job -> sandbox terminated, no cloud retry, falls back to lisa CPU
  modalCtrl.nextOptions = { failMessage: "GPU fault" };
  const jFail = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const dFail = await settled(jFail.id);
  assert.equal(dFail.status, "partial");
  assert.equal(dFail.bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.createCalls, 1, "must not auto-retry failed Modal job on Modal");
  assert.equal(modalCtrl.sandboxes.get("sb-fake-1")?.terminated, true);
  assert.match(dFail.poolErrors?.modal ?? "", /GPU fault/);
});

test("passage and ebook probes stay strictly local even when local GPU is offline and Modal is enabled", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const rec = makeRecording();
  const session = createCtcProbeSession(rec.recordingId, { waitMs: 500, sleep: async () => {} });
  try {
    const scored = await session.score({
      fragmentTexts: ["First sentence.", "Another sentence."],
      language: "eng",
      samples: [{ trackId: rec.trackId, time: 0, duration: 20 }],
    });
    assert.equal(scored.length, 1);
    assert.ok(fake.hosts.lisa.uploads.length >= 1, "probe must stage on local lisa host");
    assert.equal(modalCtrl.billingCalls, 0);
    assert.equal(modalCtrl.createCalls, 0);
  } finally {
    await session.release();
  }
});

test("cancelling a job running on Modal immediately terminates the sandbox and records cancellation", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  let polls = 0;
  modalCtrl.nextOptions = {
    holdAtStage: "encoding",
    onPoll: () => {
      if (++polls === 2) {
        transition.cancel(alignmentJob(job.id));
      }
    },
  };
  const ended = await settled(job.id, ["cancelled"]);
  assert.equal(ended.status, "cancelled");
  const sb = modalCtrl.sandboxes.get("sb-fake-1")!;
  assert.equal(sb.writes["/tmp/sonder-job/cancel"], "1");
  assert.equal(sb.terminated, true);
  assert.equal(listOpenModalRuns().length, 0);
});

test("Modal timeout terminates the sandbox and falls back cleanly to local CPU", async () => {
  setModalEnv(true, { ALIGNMENT_MODAL_TIMEOUT_SECONDS: "60" });
  fake.hosts.wsl.down = true;
  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  modalCtrl.nextOptions = {
    holdAtStage: "encoding",
    onPoll: () => {
      // Jump the fake clock past the 60s timeout + 30s grace.
      now += 120_000;
    },
  };
  const done = await settled(job.id);
  assert.equal(done.status, "partial");
  assert.equal(done.bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.sandboxes.get("sb-fake-1")?.terminated, true);
  assert.match(done.poolErrors?.modal ?? "", /timeout/i);
});

for (const sparse of [false, true]) test(`restart reconnects to an in-flight ${sparse ? "sparse" : "dense"} Modal sandbox`, async () => {
  if (sparse) {
    process.env.ALIGNMENT_SPARSE_SYNC = "1";
    selectImage();
  }
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  let polls = 0;
  modalCtrl.nextOptions = {
    holdAtStage: "encoding",
    onPoll: () => {
      if (++polls === 1) stopAlignments();
    },
  };
  await processAlignments();
  await waitSchedulerIdle();

  assert.equal(modalCtrl.createCalls, 1);
  const sb = modalCtrl.sandboxes.get("sb-fake-1")!;
  assert.equal(sb.terminated, false, "graceful stop leaves active sandbox for restart reconnect");
  assert.equal(listOpenModalRuns().length, 1);

  // A rollback must not change the request or image of this generation.
  delete process.env.ALIGNMENT_SPARSE_SYNC;
  rmSync(selector, { force: true });
  // Restart server with a new scheduler claim owner and release the hold.
  sb.holdAtStage = undefined;
  sb.onPoll = undefined;
  resetAlignmentRunnerForTests({ restart: true });
  const done = await settled(job.id);

  assert.equal(done.status, "partial");
  assert.equal(done.bookJob?.hostId, "modal");
  assert.equal(!!done.sparseResult, sparse);
  assert.equal(modalCtrl.createCalls, 1, "must reconnect instead of creating a second paid sandbox");
  assert.equal(modalCtrl.connectCalls, 1);
  assert.equal(sb.terminated, true);
  assert.equal(listOpenModalRuns().length, 0);
});

test("reapOrphanModalRuns terminates sandboxes for cancelled or deleted jobs on startup", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  modalCtrl.nextOptions = {
    holdAtStage: "encoding",
    onPoll: () => {
      stopAlignments();
    },
  };
  await processAlignments();
  await waitSchedulerIdle();
  assert.equal(listOpenModalRuns().length, 1);

  // Simulate job cancelled while server was offline.
  transition.cancel(alignmentJob(job.id));
  const swept = await reapOrphanModalRuns();
  assert.equal(swept.reaped, 1);
  assert.equal(swept.kept, 0);
  assert.equal(modalCtrl.sandboxes.get("sb-fake-1")?.terminated, true);
  assert.equal(listOpenModalRuns().length, 0);
});

test("getModalFallbackStatus reports off by default, ready with live credits when configured, and fails closed on error", async () => {
  setModalEnv(false);
  const off = await getModalFallbackStatus({ fresh: true });
  assert.equal(off.enabled, false);
  assert.equal(off.ready, false);

  setModalEnv(true, { ALIGNMENT_MODAL_MONTHLY_CAP_USD: "20" });
  modalCtrl.meteredCostUsd = 3.25;
  const ready = await getModalFallbackStatus({ fresh: true });
  assert.equal(ready.enabled, true);
  assert.equal(ready.ready, true);
  assert.equal(ready.meteredCostUsd, 3.25);
  assert.equal(ready.billedCostUsd, 0);
  assert.equal(ready.remainingUsd, 16.75);

  modalCtrl.billingError = new Error("timeout");
  const broken = await getModalFallbackStatus({ fresh: true });
  assert.equal(broken.enabled, true);
  assert.equal(broken.ready, false);
  assert.match(broken.reason ?? "", /Failed to verify Modal billing/);
});

test("enforces upload size bounds, result engine validation, and concurrency queueing before CPU fallback", async () => {
  fake.hosts.wsl.down = true;

  // 1. Oversized audio (> 1 MiB limit) skips Modal before any billing or sandbox call and runs on lisa CPU.
  setModalEnv(true, { ALIGNMENT_MODAL_MAX_UPLOAD_MIB: "1" });
  const big = makeRecording(2 * 1024 * 1024);
  const jBig = await createAlignment("modal-ebook", big.recordingId, undefined, "anchored");
  const dBig = await settled(jBig.id);
  assert.equal(dBig.bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.billingCalls, 0);
  assert.equal(modalCtrl.createCalls, 0);
  assert.match(dBig.poolErrors?.modal ?? "", /upload limit/i);

  // 2. Wrong engine returned by Modal sandbox is rejected, sandbox terminated, and falls back to lisa CPU.
  setModalEnv(true);
  modalCtrl.nextOptions = { resultEngine: "unexpected-engine-v9" };
  const jBadEng = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  const dBadEng = await settled(jBadEng.id);
  assert.equal(dBadEng.bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.sandboxes.get("sb-fake-1")?.terminated, true);
  assert.match(dBadEng.poolErrors?.modal ?? "", /unexpected-engine-v9/);

  // 3. Concurrency cap (maxConcurrent=1) holds a second job queued while Modal is busy and still has budget.
  setModalEnv(true, { ALIGNMENT_MODAL_MAX_CONCURRENT: "1", ALIGNMENT_MODAL_MONTHLY_CAP_USD: "20" });
  const recA = makeRecording();
  const recB = makeRecording();
  let releaseA: (() => void) | null = null;
  const holdPromise = new Promise<void>((resolve) => { releaseA = resolve; });
  let enteredA = false;
  let signalEntered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { signalEntered = resolve; });
  modalCtrl.nextOptions = {
    holdAtStage: "encoding",
    onPoll: async (sb) => {
      if (!enteredA) {
        enteredA = true;
        signalEntered();
        await holdPromise;
        sb.holdAtStage = undefined;
      }
    },
  };
  const jobA = await createAlignment("modal-ebook", recA.recordingId, undefined, "anchored");
  await enteredPromise;
  const jobB = await createAlignment("modal-ebook", recB.recordingId, undefined, "anchored");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(alignmentJob(jobB.id).status, "queued");
  assert.equal(fake.hosts.lisa.starts.length, 2, "lisa only ran the first two fallback tests, not jobB");

  releaseA!();
  const [doneA, doneB] = await Promise.all([settled(jobA.id), settled(jobB.id)]);
  assert.equal(doneA.bookJob?.hostId, "modal");
  assert.equal(doneB.bookJob?.hostId, "modal");
});

test("failed Modal attempt is never retried in the same round even when local CPU is busy and requeues", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  fake.hosts.lisa.busy = true;
  modalCtrl.nextOptions = { failMessage: "CUDA error" };

  const rec = makeRecording();
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  await processAlignments();
  await waitSchedulerIdle();

  assert.equal(modalCtrl.createCalls, 1);
  assert.equal(alignmentJob(job.id).status, "queued");

  // Re-pumping while lisa is still busy must NOT retry Modal a second time.
  await processAlignments();
  await waitSchedulerIdle();
  assert.equal(modalCtrl.createCalls, 1, "failed Modal attempt must not retry on subsequent scheduler ticks");

  // Once lisa frees up, the job runs locally on lisa.
  fake.hosts.lisa.busy = false;
  const done = await settled(job.id);
  assert.equal(done.status, "partial");
  assert.equal(done.bookJob?.hostId, "lisa");
  assert.equal(modalCtrl.createCalls, 1);
});

test("server stop during upload terminates the unstarted Modal sandbox and reap works even when Modal is disabled", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  const rec1 = makeRecording();
  // Two tracks so stopping during track 1's upload triggers the stop check before track 2 / start.ready.
  const audio2 = join(process.env.MEDIA_ROOT!, "audio-extra.mp3");
  writeFileSync(audio2, Buffer.alloc(512, 0x42));
  db.insert(schema.tracks).values({
    id: `${rec1.trackId}-2`, recordingId: rec1.recordingId, title: "Part 2", index: 1, duration: 200,
    chapters: [], source: audio2, sourceType: "local",
  }).run();
  modalCtrl.nextOptions = {
    onUpload: () => {
      stopAlignments();
    },
  };
  await createAlignment("modal-ebook", rec1.recordingId, undefined, "anchored");
  await processAlignments();
  await waitSchedulerIdle();

  const sb1 = modalCtrl.sandboxes.get("sb-fake-1")!;
  assert.equal(sb1.terminated, true, "unstarted sandbox must be terminated when server stops during upload");
  assert.equal(sb1.writes["/tmp/sonder-job/start.ready"], undefined);
  assert.equal(listOpenModalRuns().length, 0);

  // Now leave an active sandbox open, turn Modal OFF, and verify reapOrphanModalRuns still terminates it.
  resetAlignmentRunnerForTests({ restart: true });
  const rec2 = makeRecording();
  modalCtrl.nextOptions = {
    holdAtStage: "encoding",
    onPoll: () => {
      stopAlignments();
    },
  };
  await createAlignment("modal-ebook", rec2.recordingId, undefined, "anchored");
  await processAlignments();
  await waitSchedulerIdle();
  assert.equal(listOpenModalRuns().length, 1);

  setModalEnv(false);
  const swept = await reapOrphanModalRuns();
  assert.equal(swept.reaped, 1);
  assert.equal(modalCtrl.sandboxes.get("sb-fake-2")?.terminated, true);
  assert.equal(listOpenModalRuns().length, 0);
});

test("local GPU disabled mid-lease routes to Modal GPU before local CPU", async () => {
  setModalEnv(true);
  const rec = makeRecording();
  // Simulate local GPU being disabled right as the job is about to start on WSL (after lease, before POST /book-jobs).
  let wslDisabled = false;
  setDisabledHostCheck((hostId) => hostId === "wsl" && wslDisabled);
  fake.hosts.wsl.onBook = () => {
    // Won't be called once disabled; trigger disable right after health check passes via staging hook.
  };
  const origUpload = fake.deps.uploadFile;
  setAlignmentPoolDepsForTests({
    ...fake.deps,
    async uploadFile(localPath, remotePath, sshTarget, opts) {
      await origUpload(localPath, remotePath, sshTarget, opts);
      if (sshTarget.includes("wsl")) wslDisabled = true;
    },
  });
  const job = await createAlignment("modal-ebook", rec.recordingId, undefined, "anchored");
  const done = await settled(job.id);
  assert.equal(done.status, "partial");
  assert.equal(done.bookJob?.hostId, "modal");
  assert.equal(fake.hosts.wsl.starts.length, 0);
  assert.equal(fake.hosts.lisa.starts.length, 0);
});

test("lost create response holds full credit and routes this and over-budget books to Lisa", async () => {
  setModalEnv(true, { ALIGNMENT_MODAL_MONTHLY_CAP_USD: "0.5" });
  fake.hosts.wsl.down = true;
  modalCtrl.meteredCostUsd = 0;
  modalCtrl.createError = new Error("lost create response");
  for (let i = 0; i < 2; i++) {
    const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
    assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
  }
  assert.equal(modalCtrl.createCalls, 1);
  assert.equal(readModalLedgerSummary(now).inFlightReservedUsd, 0.375);
});

test("lost termination response retains the reservation without discarding a valid result", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  modalCtrl.nextOptions = {
    onPoll(sb) {
      sb.handle.terminate = async () => { throw new Error("no shutdown response"); };
    },
  };
  const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  assert.equal((await settled(job.id)).bookJob?.hostId, "modal");
  assert.equal(listOpenModalRuns().length, 0);
  assert.equal(readModalLedgerSummary(now).inFlightReservedUsd, 0.375);
});

test("startup cleanup retains full credit when it cannot reconnect to a sandbox", async () => {
  setModalEnv(true);
  fake.hosts.wsl.down = true;
  modalCtrl.nextOptions = { onPoll: () => stopAlignments() };
  const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
  await processAlignments();
  await waitSchedulerIdle();
  transition.cancel(alignmentJob(job.id));
  modalCtrl.sandboxes.clear();
  assert.equal((await reapOrphanModalRuns()).reaped, 1);
  assert.equal(listOpenModalRuns().length, 0);
  assert.equal(readModalLedgerSummary(now).inFlightReservedUsd, 0.375);
});

test("a progress callback failure terminates the sandbox and preserves the original error", async () => {
  setModalEnv(true);
  const { recordingId, audio } = makeRecording();
  const tracks = db.select().from(schema.tracks).all().filter(track => track.recordingId === recordingId);
  const failure = new Error("progress unavailable");
  await assert.rejects(runModalBookJob({
    id: "callback", recordingId, workerJobId: "callback-worker", resume: false,
    book: { sections: [], language: "eng" }, tracks,
  }, {
    wanted: () => true,
    stopping: () => false,
    localAudio: () => audio,
    onStarting: () => true,
    onProgress: () => { throw failure; },
    onResult: async () => {},
  }), failure);
  assert.equal(modalCtrl.sandboxes.get("sb-fake-1")?.terminated, true);
  assert.equal(listOpenModalRuns().length, 0);
  assert.equal(readModalLedgerSummary(now).activeRuns, 0);
});

for (const missingId of [true, false]) {
  test(`restart with ${missingId ? "missing sandbox ID" : "failed reconnect"} retains credit and falls back to Lisa`, async () => {
    setModalEnv(true);
    fake.hosts.wsl.down = true;
    modalCtrl.nextOptions = { onPoll: () => stopAlignments() };
    const job = await createAlignment("modal-ebook", makeRecording().recordingId, undefined, "anchored");
    await processAlignments();
    await waitSchedulerIdle();
    assert.equal(listOpenModalRuns().length, 1);
    if (missingId) sqlite.exec("UPDATE alignment_modal_runs SET sandbox_id=NULL");
    modalCtrl.sandboxes.clear();
    resetAlignmentRunnerForTests({ restart: true });
    assert.equal((await settled(job.id)).bookJob?.hostId, "lisa");
    assert.equal(modalCtrl.connectCalls, missingId ? 0 : 1);
    assert.equal(modalCtrl.createCalls, 1);
    assert.equal(listOpenModalRuns().length, 0);
    assert.equal(readModalLedgerSummary(now).inFlightReservedUsd, 0.375);
  });
}
