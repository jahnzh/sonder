/**
 * Credit-limited Modal GPU fallback for whole-book alignment (#1001).
 *
 * Runs Sonder's existing whole-book alignment engine (`worker/modal_book_runner.py` -> `BookJobs` + Wav2Vec2 Base)
 * inside an ephemeral, network-blocked Modal Sandbox (`blockNetwork: true`, bounded `timeoutMs` and `idleTimeoutMs`,
 * no persistent storage for audio/text). All spend guards in `server/alignment-modal-budget.ts` are enforced before
 * any Sandbox is created, and every error, refusal or budget exhaustion cleanly falls back to local CPU processing.
 */
import { statSync } from "node:fs";
import { extname } from "node:path";
import { gunzipSync } from "node:zlib";
import type { AlignmentModalStatus, AlignmentJob, ReaderBook } from "../src/reading-types.ts";
import { bookProgress, bookResult, type BookProgress, type BookResult, type BookStartRequest } from "./alignment-book-worker.ts";
import { BOOK_ENGINES, isBookEngine } from "./alignment-engine.ts";
import { getAlignmentPoolCoordinator } from "./alignment-pool.ts";
import {
  MODAL_HOST_ID,
  attachModalSandbox,
  billingCycleStart,
  billingMonthKey,
  evaluateModalBudget,
  findOpenModalRunForJob,
  finishModalRun,
  listOpenModalRuns,
  modalFallbackEnabled,
  parseModalUsd,
  readModalConfig,
  readModalLedgerSummary,
  reserveModalRun,
  type ModalBillingSnapshot,
  type ModalFallbackConfig,
} from "./alignment-modal-budget.ts";
import { sqlite } from "./db.ts";
import type * as schema from "./schema.ts";

export { MODAL_HOST_ID, modalFallbackEnabled };

type Track = typeof schema.tracks.$inferSelect;
type BookText = Pick<ReaderBook, "sections" | "language">;

const REMOTE_WORK_DIR = "/tmp/sonder-job";
const REMOTE_AUDIO_DIR = `${REMOTE_WORK_DIR}/audio`;
const REMOTE_REQUEST_PATH = `${REMOTE_WORK_DIR}/request.json`;
const REMOTE_START_PATH = `${REMOTE_WORK_DIR}/start.ready`;
const REMOTE_STATUS_PATH = `${REMOTE_WORK_DIR}/status.json`;
const REMOTE_RESULT_PATH = `${REMOTE_WORK_DIR}/result.json.gz`;
const REMOTE_CANCEL_PATH = `${REMOTE_WORK_DIR}/cancel`;
const REMOTE_ACK_PATH = `${REMOTE_WORK_DIR}/ack`;
const BILLING_RPC_TIMEOUT_MS = 15_000;
const STATUS_CACHE_MS = 30_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 12;

export type ModalSandboxHandle = {
  readonly sandboxId: string;
  copyFromLocal(localPath: string, remotePath: string): Promise<void>;
  writeText(remotePath: string, content: string): Promise<void>;
  readText(remotePath: string): Promise<string>;
  readBytes(remotePath: string): Promise<Uint8Array>;
  poll(): Promise<number | null>;
  terminate(): Promise<void>;
};

export type ModalSandboxCreateInput = {
  config: ModalFallbackConfig;
  command: string[];
  tags: Record<string, string>;
};

export type ModalTransport = {
  fetchBillingSummary(config: ModalFallbackConfig, now: number): Promise<ModalBillingSnapshot>;
  createSandbox(input: ModalSandboxCreateInput): Promise<ModalSandboxHandle>;
  connectSandbox(config: ModalFallbackConfig, sandboxId: string): Promise<ModalSandboxHandle>;
};

const defaultClock = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};
let clock = defaultClock;
let transportOverride: ModalTransport | null = null;
let pollIntervalMs = 5_000;
let cachedStatus: { at: number; status: AlignmentModalStatus } | null = null;

/** Tests: inject fake Modal transport, clock, or poll interval without touching real Modal APIs. */
export function setModalTransportForTests(transport: ModalTransport | null) {
  transportOverride = transport;
  cachedStatus = null;
}

export function setModalClockForTests(next: typeof defaultClock | null, nextPollMs?: number) {
  clock = next ?? defaultClock;
  pollIntervalMs = nextPollMs ?? 5_000;
}

export function resetModalStatusCache() {
  cachedStatus = null;
}

async function createSdkClient(config: ModalFallbackConfig) {
  const { ModalClient } = await import("modal");
  return new ModalClient({
    ...(config.environment ? { environment: config.environment } : {}),
  });
}

function safeCloseClient(client: { close(): void }) {
  try {
    client.close();
  } catch (error) {
    console.warn(`alignment: modal client close failed: ${(error as Error).message}`);
  }
}

function wrapSandbox(
  sandbox: Awaited<ReturnType<Awaited<ReturnType<typeof createSdkClient>>["sandboxes"]["create"]>>,
  client: Awaited<ReturnType<typeof createSdkClient>>,
): ModalSandboxHandle {
  let closed = false;
  const closeClient = () => {
    if (closed) return;
    closed = true;
    safeCloseClient(client);
  };
  return {
    sandboxId: sandbox.sandboxId,
    copyFromLocal: (localPath, remotePath) => sandbox.filesystem.copyFromLocal(localPath, remotePath),
    writeText: (remotePath, content) => sandbox.filesystem.writeText(remotePath, content),
    readText: (remotePath) => sandbox.filesystem.readText(remotePath),
    readBytes: (remotePath) => sandbox.filesystem.readBytes(remotePath),
    poll: () => sandbox.poll(),
    async terminate() {
      try {
        await sandbox.terminate();
      } finally {
        closeClient();
      }
    },
  };
}

const realModalTransport: ModalTransport = {
  async fetchBillingSummary(config, now) {
    const client = await createSdkClient(config);
    try {
      const deadline = AbortSignal.timeout(BILLING_RPC_TIMEOUT_MS);
      const lookup = await client.cpClient.workspaceNameLookup({}, { signal: deadline });
      const workspace = (lookup.username || lookup.workspaceName || "").trim();
      if (!workspace) throw new Error("Modal workspace lookup returned an empty workspace name.");
      const summary = await client.cpClient.workspaceBillingSummary(
        { startTimestamp: billingCycleStart(now) },
        { signal: deadline },
      );
      const meteredCostUsd = parseModalUsd(summary.meteredCost);
      const billedCostUsd = parseModalUsd(summary.billedCost);
      if (meteredCostUsd === null || meteredCostUsd < 0)
        throw new Error(`Modal billing summary returned unreadable meteredCost (${JSON.stringify(summary.meteredCost)}).`);
      if (billedCostUsd === null || billedCostUsd < 0)
        throw new Error(`Modal billing summary returned unreadable billedCost (${JSON.stringify(summary.billedCost)}).`);
      return { workspace, meteredCostUsd, billedCostUsd, checkedAt: now };
    } finally {
      safeCloseClient(client);
    }
  },

  async createSandbox({ config, command, tags }) {
    const client = await createSdkClient(config);
    try {
      const app = await client.apps.fromName(config.appName, {
        ...(config.environment ? { environment: config.environment } : {}),
        createIfMissing: true,
      });
      const image = await client.images.fromName(config.imageName, {
        ...(config.environment ? { environment: config.environment } : {}),
      });
      const sandbox = await client.sandboxes.create(app, image, {
        gpu: config.gpu,
        cpu: config.cpu,
        memoryMiB: config.memoryMiB,
        timeoutMs: config.timeoutSeconds * 1000,
        idleTimeoutMs: config.idleTimeoutSeconds * 1000,
        blockNetwork: true,
        workdir: "/worker",
        command,
        env: {
          ALIGNMENT_CTC_DEVICE: "cuda",
          ALIGNMENT_CTC_PRECISION: "float16",
          ALIGNMENT_BOOK_MODEL: "wav2vec2-base",
          PYTHONUNBUFFERED: "1",
        },
      });
      await sandbox.setTags(tags).catch(() => undefined);
      return wrapSandbox(sandbox, client);
    } catch (error) {
      safeCloseClient(client);
      throw error;
    }
  },

  async connectSandbox(config, sandboxId) {
    const client = await createSdkClient(config);
    try {
      const sandbox = await client.sandboxes.fromId(sandboxId);
      return wrapSandbox(sandbox, client);
    } catch (error) {
      safeCloseClient(client);
      throw error;
    }
  },
};

function modalTransport(): ModalTransport {
  return transportOverride ?? realModalTransport;
}

function safeAudioExt(localPath: string) {
  const ext = extname(localPath).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ".audio";
}

function runnerCommand(config: ModalFallbackConfig) {
  const waitStartSeconds = Math.min(300, Math.max(30, Math.floor(config.timeoutSeconds / 2)));
  // Leave a 60s safety margin inside the Sandbox timeout so the runner can write status/result and clean up.
  const deadlineSeconds = Math.max(30, config.timeoutSeconds - 60);
  const ackWaitSeconds = Math.min(90, Math.max(15, Math.floor(config.idleTimeoutSeconds / 2)));
  return [
    "python3",
    "/worker/modal_book_runner.py",
    "--work-dir", REMOTE_WORK_DIR,
    "--models-root", "/opt/sonder-models",
    "--wait-start-seconds", String(waitStartSeconds),
    "--deadline-seconds", String(deadlineSeconds),
    "--ack-wait-seconds", String(ackWaitSeconds),
  ];
}

function decodeResultPayload(bytes: Uint8Array): unknown {
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const text = (isGzip ? gunzipSync(bytes) : Buffer.from(bytes)).toString("utf8");
  return JSON.parse(text);
}

async function safeTerminate(sandbox: ModalSandboxHandle | null, sendCancel = false) {
  if (!sandbox) return;
  if (sendCancel) {
    await sandbox.writeText(REMOTE_CANCEL_PATH, "1").catch(() => undefined);
  }
  await sandbox.terminate().catch(() => undefined);
}

export type ModalBookRunHooks = {
  wanted: () => boolean;
  stopping: () => boolean;
  localAudio: (track: Track) => string | null;
  onStarting: () => boolean;
  onProgress: (progress: BookProgress, firstAnswer: boolean) => void;
  onResult: (result: BookResult) => Promise<void>;
};

export type ModalBookRunOutcome =
  | { kind: "done" }
  | { kind: "stopped" }
  | { kind: "busy" }
  | { kind: "failed"; error: string }
  | { kind: "fallback"; reason: string; markTried: boolean };

/**
 * Runs (or reconnects to) a whole-book alignment job on Modal GPU.
 * Never throws for cloud/config/budget errors: returns `{ kind: "fallback" }` so the caller immediately falls back
 * to local CPU processing.
 */
export async function runModalBookJob(
  input: {
    id: string;
    recordingId: string;
    audioFingerprint?: string;
    workerJobId: string;
    book: BookText;
    tracks: Track[];
    resume: boolean;
  },
  hooks: ModalBookRunHooks,
): Promise<ModalBookRunOutcome> {
  const state = readModalConfig();
  if (!state.enabled) return { kind: "fallback", reason: "Modal fallback is disabled.", markTried: false };
  if (!state.ok) return { kind: "fallback", reason: `config: ${state.reason}`, markTried: false };
  const config = state.config;

  const coord = getAlignmentPoolCoordinator();
  if (!coord.holdRecording(input.recordingId, input.id)) {
    return { kind: "busy" };
  }

  let runId: string | null = null;
  let sandbox: ModalSandboxHandle | null = null;
  let startedAt = clock.now();

  try {
    if (input.resume) {
      const open = findOpenModalRunForJob(input.id, input.workerJobId);
      if (!open || !open.sandbox_id) {
        if (open) finishModalRun(open.id, "failed", { now: clock.now(), error: "Modal sandbox id was not recorded before restart." });
        return { kind: "fallback", reason: "Modal run could not be reconnected after restart.", markTried: true };
      }
      runId = open.id;
      startedAt = open.started_at;
      try {
        sandbox = await modalTransport().connectSandbox(config, open.sandbox_id);
      } catch (error) {
        const reason = `Modal sandbox ${open.sandbox_id} could not be reconnected: ${(error as Error).message}`;
        finishModalRun(open.id, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }
    } else {
      // Pre-validate tracks, durations, and upload/audio bounds BEFORE making any cloud call.
      const durations = new Map(
        (sqlite.prepare("SELECT id, duration FROM tracks WHERE recording_id=?").all(input.recordingId) as { id: string; duration: number }[])
          .map((row) => [row.id, row.duration]),
      );
      const uploads: { track: Track; localPath: string; remotePath: string; duration: number; bytes: number }[] = [];
      let totalBytes = 0;
      let totalDuration = 0;
      for (let i = 0; i < input.tracks.length; i++) {
        const track = input.tracks[i];
        const localPath = hooks.localAudio(track);
        if (!localPath) return { kind: "failed", error: "The required audio file is unavailable." };
        const duration = durations.get(track.id) || track.duration;
        if (!(duration > 0)) return { kind: "failed", error: `The length of "${track.title}" is not known yet. Retry once it is.` };
        let bytes: number;
        try {
          bytes = statSync(localPath).size;
        } catch (error) {
          return { kind: "fallback", reason: `local audio stat failed: ${(error as Error).message}`, markTried: false };
        }
        totalBytes += bytes;
        totalDuration += duration;
        uploads.push({
          track,
          localPath,
          remotePath: `${REMOTE_AUDIO_DIR}/${String(i).padStart(4, "0")}${safeAudioExt(localPath)}`,
          duration,
          bytes,
        });
      }
      if (totalBytes > config.maxUploadBytes) {
        const mib = Math.round(totalBytes / (1024 * 1024));
        const limitMiB = Math.round(config.maxUploadBytes / (1024 * 1024));
        return { kind: "fallback", reason: `bounds: audio is ${mib} MiB, over the ${limitMiB} MiB Modal upload limit.`, markTried: false };
      }
      if (totalDuration > config.maxAudioSeconds) {
        const hours = (totalDuration / 3600).toFixed(1);
        const limitHours = (config.maxAudioSeconds / 3600).toFixed(1);
        return { kind: "fallback", reason: `bounds: audio is ${hours}h, over the ${limitHours}h Modal duration limit.`, markTried: false };
      }

      // Live billing guard: fail closed if billing cannot be verified.
      let billing: ModalBillingSnapshot;
      try {
        billing = await modalTransport().fetchBillingSummary(config, clock.now());
      } catch (error) {
        return { kind: "fallback", reason: `billing: failed to verify Modal credits (${(error as Error).message}).`, markTried: false };
      }

      const reserved = reserveModalRun(config, billing, {
        jobId: input.id,
        workerJobId: input.workerJobId,
        now: clock.now(),
      });
      if (!reserved.ok) {
        if (reserved.kind === "busy") return { kind: "busy" };
        return { kind: "fallback", reason: `budget: ${reserved.reason}`, markTried: false };
      }
      runId = reserved.run.id;
      startedAt = reserved.run.started_at;
      cachedStatus = null;

      if (hooks.stopping() || !hooks.wanted()) {
        finishModalRun(runId, "cancelled", { now: clock.now(), error: "Job stopped before Modal sandbox creation." });
        return { kind: "stopped" };
      }

      try {
        sandbox = await modalTransport().createSandbox({
          config,
          command: runnerCommand(config),
          tags: { app: "sonder", jobId: input.id, workerJobId: input.workerJobId },
        });
        attachModalSandbox(runId, sandbox.sandboxId);
      } catch (error) {
        const reason = `sandbox: could not start Modal sandbox (${(error as Error).message}).`;
        finishModalRun(runId, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }

      if (!hooks.onStarting()) {
        await safeTerminate(sandbox, true);
        finishModalRun(runId, "cancelled", { now: clock.now(), error: "Job became inactive before upload." });
        return { kind: "stopped" };
      }

      // Stream audio files and request.json into the ephemeral Sandbox, then drop the start sentinel.
      try {
        for (const item of uploads) {
          if (hooks.stopping()) return { kind: "stopped" };
          if (!hooks.wanted()) {
            await safeTerminate(sandbox, true);
            finishModalRun(runId, "cancelled", { now: clock.now(), error: "Cancelled during upload." });
            return { kind: "stopped" };
          }
          await sandbox.copyFromLocal(item.localPath, item.remotePath);
        }
        const request: BookStartRequest = {
          jobId: input.workerJobId,
          recordingId: input.recordingId,
          audioFingerprint: input.audioFingerprint,
          language: "eng",
          sentences: input.book.sections.flatMap((section) =>
            section.paragraphs.map((paragraph) => ({ id: paragraph.id, section: section.index, text: paragraph.text }))),
          tracks: uploads.map((item) => ({ id: item.track.id, audio: item.remotePath, duration: item.duration })),
        };
        await sandbox.writeText(REMOTE_REQUEST_PATH, JSON.stringify(request));
        await sandbox.writeText(REMOTE_START_PATH, "1");
      } catch (error) {
        const reason = `upload: could not stage book on Modal (${(error as Error).message}).`;
        await safeTerminate(sandbox, true);
        finishModalRun(runId, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }
    }

    // Poll progress until completion, failure, cancellation, or hard runtime deadline.
    const hardDeadline = startedAt + config.timeoutSeconds * 1000 + 30_000;
    let firstAnswer = !input.resume;
    let consecutivePollErrors = 0;

    for (;;) {
      if (hooks.stopping()) return { kind: "stopped" };
      if (!hooks.wanted()) {
        await safeTerminate(sandbox, true);
        finishModalRun(runId, "cancelled", { now: clock.now(), error: "Job paused, cancelled, or superseded." });
        return { kind: "stopped" };
      }
      if (clock.now() >= hardDeadline) {
        const reason = `timeout: Modal sandbox exceeded its ${config.timeoutSeconds}s runtime limit.`;
        await safeTerminate(sandbox, true);
        finishModalRun(runId, "timed_out", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }

      let rawStatus: string | null = null;
      let lastPollError = "";
      try {
        rawStatus = await sandbox.readText(REMOTE_STATUS_PATH);
        consecutivePollErrors = 0;
      } catch (error) {
        lastPollError = (error as Error).message;
        const exitCode = await sandbox.poll().catch(() => null);
        if (exitCode !== null) {
          const reason = `sandbox: Modal container exited prematurely (code ${exitCode}; ${lastPollError}).`;
          await safeTerminate(sandbox);
          finishModalRun(runId, "failed", { now: clock.now(), error: reason });
          return { kind: "fallback", reason, markTried: true };
        }
        if (++consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          const reason = `sandbox: Modal status could not be read across repeated polls (${lastPollError}).`;
          await safeTerminate(sandbox, true);
          finishModalRun(runId, "failed", { now: clock.now(), error: reason });
          return { kind: "fallback", reason, markTried: true };
        }
        await clock.sleep(pollIntervalMs);
        continue;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawStatus);
      } catch (error) {
        if (++consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          const reason = `sandbox: Modal status JSON stayed unreadable (${(error as Error).message}).`;
          await safeTerminate(sandbox, true);
          finishModalRun(runId, "failed", { now: clock.now(), error: reason });
          return { kind: "fallback", reason, markTried: true };
        }
        await clock.sleep(pollIntervalMs);
        continue;
      }
      const parsed = bookProgress.safeParse(parsedJson);
      if (!parsed.success || parsed.data.jobId !== input.workerJobId) {
        await clock.sleep(pollIntervalMs);
        continue;
      }
      const progress = parsed.data;
      if (progress.state === "failed") {
        const reason = `worker: Modal alignment failed: ${progress.error || "no reason given"}`;
        await safeTerminate(sandbox);
        finishModalRun(runId, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }
      if (progress.state === "cancelled") {
        const reason = "worker: Modal alignment was cancelled inside the sandbox.";
        await safeTerminate(sandbox);
        finishModalRun(runId, "cancelled", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }

      hooks.onProgress(progress, firstAnswer);
      firstAnswer = false;

      if (progress.state !== "done") {
        const exitCode = await sandbox.poll().catch(() => null);
        if (exitCode !== null) {
          // Re-check status once in case done was written right before exit.
          const finalText = await sandbox.readText(REMOTE_STATUS_PATH).catch(() => null);
          let finalParsed: ReturnType<typeof bookProgress.safeParse> | null = null;
          if (finalText) {
            try {
              finalParsed = bookProgress.safeParse(JSON.parse(finalText));
            } catch (error) {
              console.warn(`alignment: unreadable final Modal status for ${input.id}: ${(error as Error).message}`);
            }
          }
          if (!finalParsed?.success || finalParsed.data.state !== "done") {
            const reason = `sandbox: Modal container exited while in state ${progress.state} (code ${exitCode}).`;
            await safeTerminate(sandbox);
            finishModalRun(runId, "failed", { now: clock.now(), error: reason });
            return { kind: "fallback", reason, markTried: true };
          }
        } else {
          await clock.sleep(pollIntervalMs);
          continue;
        }
      }

      // Fetch and validate the alignment result with the exact same schema and engine checks as local workers.
      let resultBody: unknown;
      try {
        const bytes = await sandbox.readBytes(REMOTE_RESULT_PATH);
        resultBody = decodeResultPayload(bytes);
      } catch (error) {
        const reason = `result: could not read Modal alignment result (${(error as Error).message}).`;
        await safeTerminate(sandbox);
        finishModalRun(runId, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }

      const validated = bookResult.safeParse(resultBody);
      if (!validated.success || validated.data.jobId !== input.workerJobId) {
        const reason = "result: Modal returned an alignment result this server cannot read.";
        await safeTerminate(sandbox);
        finishModalRun(runId, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }
      if (!isBookEngine(validated.data.engine)) {
        const reason = `result: Modal used engine ${validated.data.engine}, expected one of ${BOOK_ENGINES.join(", ")}.`;
        await safeTerminate(sandbox);
        finishModalRun(runId, "failed", { now: clock.now(), error: reason });
        return { kind: "fallback", reason, markTried: true };
      }

      // Acknowledge and immediately terminate the Sandbox so billing stops at once.
      await sandbox.writeText(REMOTE_ACK_PATH, "1").catch(() => undefined);
      await safeTerminate(sandbox);
      finishModalRun(runId, "done", { now: clock.now() });
      cachedStatus = null;
      await hooks.onResult(validated.data);
      return { kind: "done" };
    }
  } finally {
    coord.releaseRecording(input.recordingId, input.id);
    cachedStatus = null;
  }
}

/**
 * Startup recovery: terminates any Modal Sandboxes left open by jobs that are no longer active or have exceeded
 * their lifetime, and reconciles their ledger entries so no orphaned container can keep billing.
 */
export async function reapOrphanModalRuns() {
  const openRuns = listOpenModalRuns();
  if (!openRuns.length) return { reaped: 0, kept: 0 };
  const state = readModalConfig();
  const now = clock.now();
  let reaped = 0;
  let kept = 0;
  for (const run of openRuns) {
    const row = sqlite.prepare(
      "SELECT json_extract(metadata,'$.status') AS status, json_extract(metadata,'$.bookJob.id') AS book_job_id, json_extract(metadata,'$.bookJob.hostId') AS host_id FROM alignment_working WHERE id=?",
    ).get(run.job_id) as { status: string | null; book_job_id: string | null; host_id: string | null } | undefined;
    const stillActiveOnModal = !!row
      && (row.status === "queued" || row.status === "copying" || row.status === "processing")
      && row.book_job_id === run.worker_job_id
      && row.host_id === MODAL_HOST_ID;
    const maxAgeMs = state.enabled && state.ok ? (state.config.timeoutSeconds + 120) * 1000 : 1800 * 1000;
    const expired = now - run.started_at > maxAgeMs;
    if (stillActiveOnModal && !expired) {
      kept++;
      continue;
    }
    if (run.sandbox_id && state.enabled && state.ok) {
      try {
        const handle = await modalTransport().connectSandbox(state.config, run.sandbox_id);
        await safeTerminate(handle, true);
      } catch (error) {
        // Sandbox may already have exited or credentials may be absent; record in server logs.
        console.warn(`alignment: orphan Modal sandbox ${run.sandbox_id} terminate skipped: ${(error as Error).message}`);
      }
    }
    finishModalRun(run.id, expired ? "timed_out" : "orphaned", {
      now,
      error: expired ? "Modal sandbox exceeded maximum lifetime before restart." : "Orphaned Modal sandbox reaped on startup.",
    });
    reaped++;
  }
  cachedStatus = null;
  return { reaped, kept };
}

/** Admin pool status summary for Modal fallback (`GET /api/alignments/pool`). */
export async function getModalFallbackStatus(options: { fresh?: boolean } = {}): Promise<AlignmentModalStatus> {
  const now = clock.now();
  if (!options.fresh && cachedStatus && now - cachedStatus.at < STATUS_CACHE_MS) {
    return cachedStatus.status;
  }
  const ledger = readModalLedgerSummary(now);
  const state = readModalConfig();
  if (!state.enabled) {
    const status: AlignmentModalStatus = {
      enabled: false,
      ready: false,
      reason: "Modal cloud fallback is off (default).",
      workspace: null,
      gpu: null,
      monthlyCapUsd: 0,
      maxConcurrent: 0,
      activeRuns: ledger.activeRuns,
      reservedUsd: ledger.inFlightReservedUsd,
      localMonthUsd: ledger.localMonthUsd,
      meteredCostUsd: null,
      billedCostUsd: null,
      remainingUsd: null,
      billingMonth: ledger.billingMonth,
    };
    cachedStatus = { at: now, status };
    return status;
  }
  if (!state.ok) {
    const status: AlignmentModalStatus = {
      enabled: true,
      ready: false,
      reason: state.reason,
      workspace: process.env.ALIGNMENT_MODAL_WORKSPACE?.trim() || null,
      gpu: process.env.ALIGNMENT_MODAL_GPU?.trim() || null,
      monthlyCapUsd: 0,
      maxConcurrent: 0,
      activeRuns: ledger.activeRuns,
      reservedUsd: ledger.inFlightReservedUsd,
      localMonthUsd: ledger.localMonthUsd,
      meteredCostUsd: null,
      billedCostUsd: null,
      remainingUsd: null,
      billingMonth: ledger.billingMonth,
    };
    cachedStatus = { at: now, status };
    return status;
  }
  const config = state.config;
  let billing: ModalBillingSnapshot | null = null;
  let billingError: string | null = null;
  try {
    billing = await modalTransport().fetchBillingSummary(config, now);
  } catch (error) {
    billingError = `Failed to verify Modal billing: ${(error as Error).message}`;
  }
  if (!billing) {
    const status: AlignmentModalStatus = {
      enabled: true,
      ready: false,
      reason: billingError,
      workspace: config.workspace,
      gpu: config.gpu,
      monthlyCapUsd: config.monthlyCapUsd,
      maxConcurrent: config.maxConcurrent,
      activeRuns: ledger.activeRuns,
      reservedUsd: ledger.inFlightReservedUsd,
      localMonthUsd: ledger.localMonthUsd,
      meteredCostUsd: null,
      billedCostUsd: null,
      remainingUsd: null,
      billingMonth: ledger.billingMonth,
    };
    cachedStatus = { at: now, status };
    return status;
  }
  const check = evaluateModalBudget(config, billing, ledger);
  const status: AlignmentModalStatus = {
    enabled: true,
    ready: check.allowed || check.kind === "busy",
    reason: check.allowed ? null : check.reason,
    workspace: config.workspace,
    gpu: config.gpu,
    monthlyCapUsd: config.monthlyCapUsd,
    maxConcurrent: config.maxConcurrent,
    activeRuns: ledger.activeRuns,
    reservedUsd: ledger.inFlightReservedUsd,
    localMonthUsd: ledger.localMonthUsd,
    meteredCostUsd: billing.meteredCostUsd,
    billedCostUsd: billing.billedCostUsd,
    remainingUsd: check.remainingUsd,
    billingMonth: ledger.billingMonth,
  };
  cachedStatus = { at: now, status };
  return status;
}
