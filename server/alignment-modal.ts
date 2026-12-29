import { selectedModalImage } from "./alignment-release.ts";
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
import { bookProgress, bookResult, sparseStats, type BookProgress, type BookResult, type BookStartRequest } from "./alignment-book-worker.ts";
import { BOOK_ENGINE, BOOK_ENGINES, isBookEngine } from "./alignment-engine.ts";
import { getAlignmentPoolCoordinator } from "./alignment-pool.ts";
import {
  MODAL_HOST_ID,
  attachModalSandbox,
  billingCycleStart,
  matchesBillingCycle,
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
  type ModalRunStatus,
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
  imageId: string | null;
  config: ModalFallbackConfig;
  command: string[];
  tags: Record<string, string>;
};

export type ModalTransport = {
  fetchBillingSummary(config: ModalFallbackConfig, now: number): Promise<ModalBillingSnapshot>;
  createSandbox(input: ModalSandboxCreateInput): Promise<ModalSandboxHandle>;
  connectSandbox(options: { environment?: string }, sandboxId: string): Promise<ModalSandboxHandle>;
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

async function createSdkClient(options: { environment?: string }) {
  const { ModalClient } = await import("modal");
  return new ModalClient({
    ...(options.environment ? { environment: options.environment } : {}),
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
    // modal@0.12.0 SandboxFilesystem.writeText expects (data, remotePath).
    writeText: (remotePath, content) => sandbox.filesystem.writeText(content, remotePath),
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
      if (!matchesBillingCycle(summary.startTimestamp, summary.endTimestamp, now)) {
        throw new Error("Modal billing summary does not cover the current UTC billing month.");
      }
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

  async createSandbox({ config, command, tags, imageId }) {
    const client = await createSdkClient(config);
    try {
      const app = await client.apps.fromName(config.appName, {
        ...(config.environment ? { environment: config.environment } : {}),
        createIfMissing: true,
      });
      const image = imageId ? await client.images.fromId(imageId) : await client.images.fromName(config.imageName, {
        ...(config.environment ? { environment: config.environment } : {}),
      });
      const sandbox = await client.sandboxes.create(app, image, {
        gpu: config.gpu,
        cpu: config.cpu,
        cpuLimit: config.cpu,
        memoryMiB: config.memoryMiB,
        memoryLimitMiB: config.memoryMiB,
        timeoutMs: config.timeoutSeconds * 1000,
        idleTimeoutMs: config.idleTimeoutSeconds * 1000,
        blockNetwork: true,
        workdir: "/worker",
        command,
        env: {
          ALIGNMENT_CTC_DEVICE: "cuda",
          ALIGNMENT_CTC_PRECISION: "float16",
          ALIGNMENT_BOOK_MODEL: "wav2vec2-base",
          ALIGNMENT_BOOK_NATIVE_VITERBI: "1",
          ALIGNMENT_BOOK_ALIGN_WORKERS: String(config.cpu),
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

  async connectSandbox(options, sandboxId) {
    const client = await createSdkClient(options);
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
  // Allow up to 60% of the Sandbox lifetime (capped at 600s) for staging large multi-file books over home uplinks;
  // Modal's outer timeoutMs still bounds the entire Sandbox lifetime (upload + compute).
  const waitStartSeconds = Math.min(600, Math.max(60, Math.floor(config.timeoutSeconds * 0.6)));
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
  if (!sandbox) return "uncertain" as const;
  if (sendCancel) {
    await sandbox.writeText(REMOTE_CANCEL_PATH, "1").catch(() => undefined);
  }
  try {
    await sandbox.terminate();
    return "terminated" as const;
  } catch (error) {
    console.warn(`alignment: unconfirmed Modal shutdown, retaining full reservation: ${(error as Error).message}`);
    return "uncertain" as const;
  }
}

// The catalogue stores only the first language and an ASIN can come from a
// shared torrent. Even a manual link cannot establish spoken language alone.
// Pack editions inherit one language for all files. Require a dedicated edition.
function englishRecording(recordingId: string) {
  const row = sqlite.prepare(`
    SELECT e.language AS edition, l.language AS linked, l.recording_id AS link
    FROM recordings r JOIN audio_editions e ON e.id=r.edition_id
    LEFT JOIN recording_release_links l ON l.recording_id=r.id WHERE r.id=?
      AND NOT EXISTS (SELECT 1 FROM acquisition_works WHERE book_id=e.id)
      AND NOT EXISTS (SELECT 1 FROM recordings other WHERE other.edition_id=e.id AND other.id<>r.id)
  `).get(recordingId) as { edition: string | null; linked: string | null; link: string | null } | undefined;
  const english = (tag: string | null) => /^(?:english|eng|en(?:[-_](?:us|gb|uk|ca|au|nz|ie))?)$/i.test(tag?.trim() ?? "");
  return !!row && english(row.edition) && (row.link === null || english(row.linked));
}

function validModalIntervals(result: BookResult, request: BookStartRequest) {
  if (result.outcome !== "mapped")
    return ["text_mismatch", "unsynced", "language_not_supported"].includes(result.outcome) && !result.intervals.length;
  if (!result.intervals.length) return false;
  const sections = new Map(request.sentences.map(s => [s.id, s.section]));
  const durations = new Map(request.tracks.map(t => [t.id, t.duration]));
  const seen = new Set<string>();
  return result.intervals.every(({ paragraphId, section, trackId, start, end }) => {
    const duration = durations.get(trackId);
    if (!sections.has(paragraphId) || seen.has(paragraphId) ||
        (section !== undefined && section !== sections.get(paragraphId)) ||
        !duration || end <= start || end > duration) return false;
    seen.add(paragraphId);
    return true;
  });
}

export type ModalBookRunHooks = {
  wanted: () => boolean;
  stopping: () => boolean;
  localAudio: (track: Track) => string | null;
  onStarting: () => boolean;
  onProgress: (progress: BookProgress, firstAnswer: boolean) => void;
  /** Publish synchronously before acknowledging the remote result. */
  onResult: (result: BookResult) => void;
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
    sparseSync?: true;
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
  let request: BookStartRequest | undefined;

  const closeRun = async (
    status: Exclude<ModalRunStatus, "starting" | "running">,
    error?: string,
    sendCancel = false,
  ) => {
    if (!runId) return;
    const closingId = runId;
    runId = null;
    const shutdown = await safeTerminate(sandbox, sendCancel);
    finishModalRun(closingId, status, { now: clock.now(), shutdown, error });
  };

  const abortAndFallback = async (
    reason: string,
    status: "failed" | "cancelled" | "timed_out" = "failed",
    sendCancel = false,
  ): Promise<ModalBookRunOutcome> => {
    await closeRun(status, reason, sendCancel);
    return { kind: "fallback", reason, markTried: true };
  };

  try {
    if (input.resume) {
      const open = findOpenModalRunForJob(input.id, input.workerJobId);
      if (!open) {
        return { kind: "fallback", reason: "Modal run could not be reconnected after restart.", markTried: true };
      }
      runId = open.id;
      if (!open.sandbox_id) return abortAndFallback("Modal sandbox id was not recorded before restart.");
      startedAt = open.started_at;
      try {
        sandbox = await modalTransport().connectSandbox(config, open.sandbox_id);
      } catch (error) {
        const reason = `Modal sandbox ${open.sandbox_id} could not be reconnected: ${(error as Error).message}`;
        return abortAndFallback(reason);
      }
    } else {
      if (!englishRecording(input.recordingId))
        return { kind: "fallback", reason: "language: English recording metadata required.", markTried: false };
      // Resolve once before billing and reservation. A concurrent rollback must not
      // substitute an older image between checking capability and creating the sandbox.
      let imageId: string | null;
      try {
        imageId = selectedModalImage(config, input.sparseSync);
      } catch (error) {
        const reason = error instanceof SyntaxError ? "invalid selector JSON" : "missing or incompatible release";
        return { kind: "fallback", reason: `image: Modal ${reason}.`, markTried: false };
      }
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
        finishModalRun(runId, "cancelled", { shutdown: "not_started", now: clock.now(), error: "Job stopped before Modal sandbox creation." });
        return { kind: "stopped" };
      }

      try {
        sandbox = await modalTransport().createSandbox({
          config,
          imageId,
          command: runnerCommand(config),
          tags: { app: "sonder", jobId: input.id, workerJobId: input.workerJobId },
        });
        attachModalSandbox(runId, sandbox.sandboxId);
      } catch (error) {
        return abortAndFallback(`sandbox: could not start Modal sandbox (${(error as Error).message}).`);
      }

      if (!hooks.onStarting()) {
        await closeRun("cancelled", "Job became inactive before upload.", true);
        return { kind: "stopped" };
      }

      // Stream audio files and request.json into the ephemeral Sandbox, then drop the start sentinel.
      // If the server stops before start.ready is written, terminate immediately so an unstarted Sandbox never leaks.
      try {
        for (const item of uploads) {
          if (hooks.stopping() || !hooks.wanted()) {
            await closeRun("cancelled", "Stopped during upload before Modal job start.", true);
            return { kind: "stopped" };
          }
          if (!englishRecording(input.recordingId)) return abortAndFallback("language: recording metadata changed.", "failed", true);
          await sandbox.copyFromLocal(item.localPath, item.remotePath);
        }
        if (!englishRecording(input.recordingId)) return abortAndFallback("language: recording metadata changed.", "failed", true);
        request = {
          jobId: input.workerJobId,
          recordingId: input.recordingId,
          audioFingerprint: input.audioFingerprint,
          language: "eng",
          ...(input.sparseSync ? { sparseSync: true } : {}),
          sentences: input.book.sections.flatMap((section) =>
            section.paragraphs.map((paragraph) => ({ id: paragraph.id, section: section.index, text: paragraph.text }))),
          tracks: uploads.map((item) => ({ id: item.track.id, audio: item.remotePath, duration: item.duration })),
        };
        await sandbox.writeText(REMOTE_REQUEST_PATH, JSON.stringify(request));
        await sandbox.writeText(REMOTE_START_PATH, "1");
      } catch (error) {
        return abortAndFallback(`upload: could not stage book on Modal (${(error as Error).message}).`, "failed", true);
      }
    }

    // Poll progress until completion, failure, cancellation, or hard runtime deadline.
    const hardDeadline = startedAt + config.timeoutSeconds * 1000 + 30_000;
    let firstAnswer = !input.resume;
    let consecutivePollErrors = 0;

    for (;;) {
      if (hooks.stopping()) return { kind: "stopped" };
      if (!hooks.wanted()) {
        await closeRun("cancelled", "Job paused, cancelled, or superseded.", true);
        return { kind: "stopped" };
      }
      if (clock.now() >= hardDeadline) {
        return abortAndFallback(`timeout: Modal sandbox exceeded its ${config.timeoutSeconds}s runtime limit.`, "timed_out", true);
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
          return abortAndFallback(`sandbox: Modal container exited prematurely (code ${exitCode}; ${lastPollError}).`);
        }
        if (++consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          return abortAndFallback(`sandbox: Modal status could not be read across repeated polls (${lastPollError}).`, "failed", true);
        }
        await clock.sleep(pollIntervalMs);
        continue;
      }

      // Shutdown can release the job claim while a poll is in flight. Leave it for restart.
      if (hooks.stopping()) return { kind: "stopped" };

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawStatus);
      } catch (error) {
        if (++consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          return abortAndFallback(`sandbox: Modal status JSON stayed unreadable (${(error as Error).message}).`, "failed", true);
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
        return abortAndFallback(`worker: Modal alignment failed: ${progress.error || "no reason given"}`);
      }
      if (progress.state === "cancelled") {
        return abortAndFallback("worker: Modal alignment was cancelled inside the sandbox.", "cancelled");
      }

      // Remote completion is still resumable until the map is committed locally.
      if (progress.state !== "done") {
        hooks.onProgress(progress, firstAnswer);
        firstAnswer = false;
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
          if (!finalParsed?.success || finalParsed.data.jobId !== input.workerJobId || finalParsed.data.state !== "done") {
            return abortAndFallback(`sandbox: Modal container exited while in state ${progress.state} (code ${exitCode}).`);
          }
        } else {
          await clock.sleep(pollIntervalMs);
          continue;
        }
      }

      // Fetch and validate the alignment result with the exact same schema and engine checks as local workers.
      let resultBody: unknown;
      try {
        if (!request) {
          // The runner keeps the actual uploaded request until ACK. Bind it to
          // this generation and reject changed text, tracks or duration bounds.
          const original: BookStartRequest = JSON.parse(await sandbox.readText(REMOTE_REQUEST_PATH));
          const sentences = input.book.sections.flatMap(section => section.paragraphs.map(
            p => ({ id: p.id, section: section.index, text: p.text })));
          if (hooks.stopping()) return { kind: "stopped" };
          if (original.jobId !== input.workerJobId || original.recordingId !== input.recordingId ||
              original.audioFingerprint !== input.audioFingerprint || original.sparseSync !== input.sparseSync ||
              JSON.stringify(original.sentences) !== JSON.stringify(sentences) ||
              original.tracks.length !== input.tracks.length ||
              !original.tracks.every((t, i) => t.id === input.tracks[i].id && t.duration === input.tracks[i].duration)) {
            return abortAndFallback("result: Modal request changed during restart.");
          }
          request = original;
        }
        const bytes = await sandbox.readBytes(REMOTE_RESULT_PATH);
        resultBody = decodeResultPayload(bytes);
      } catch (error) {
        if (hooks.stopping()) return { kind: "stopped" };
        return abortAndFallback(`result: could not read Modal alignment result (${(error as Error).name}).`);
      }

      if (hooks.stopping()) return { kind: "stopped" };
      if (!hooks.wanted()) {
        await closeRun("cancelled", "Job stopped while reading its result.", true);
        return { kind: "stopped" };
      }
      const validated = bookResult.safeParse(resultBody);
      if (!validated.success || validated.data.jobId !== input.workerJobId) {
        return abortAndFallback("result: Modal returned an alignment result this server cannot read.");
      }
      if (!isBookEngine(validated.data.engine)) {
        return abortAndFallback(`result: Modal used engine ${validated.data.engine}, expected one of ${BOOK_ENGINES.join(", ")}.`);
      }

      if (input.sparseSync) {
        const stats = sparseStats.safeParse(validated.data.stats);
        if (validated.data.engine !== BOOK_ENGINE || !stats.success || stats.data.language !== "en" || stats.data.model !== "wav2vec2-base-cuda" ||
            stats.data.candidateClips === undefined || validated.data.recordingId !== input.recordingId ||
            validated.data.audioFingerprint !== input.audioFingerprint ||
            !["mapped", "text_mismatch"].includes(validated.data.outcome)) {
          return abortAndFallback("result: expected adaptive English sparse alignment from Modal.");
        }
      }

      if (!validModalIntervals(validated.data, request))
        return abortAndFallback("result: invalid Modal intervals for this book.");
      // A crash before publication can resume. After publication the startup
      // reaper owns any sandbox left between this write and termination.
      hooks.onResult(validated.data);
      await sandbox.writeText(REMOTE_ACK_PATH, "1").catch(() => undefined);
      await closeRun("done");
      cachedStatus = null;
      return { kind: "done" };
    }
  } catch (error) {
    // A callback can fail while a sandbox is live. Preserve the original job failure.
    await closeRun("failed", String(error), true).catch((cleanupError) => {
      console.warn("alignment: Modal cleanup failed, leaving reservation for startup recovery", cleanupError);
    });
    throw error;
  } finally {
    coord.releaseRecording(input.recordingId, input.id);
    cachedStatus = null;
  }
}

/**
 * Startup recovery: terminates any Modal Sandboxes left open by jobs that are no longer active, have exceeded
 * their lifetime, or remain open after Modal was disabled, and reconciles their ledger entries.
 */
export async function reapOrphanModalRuns() {
  const openRuns = listOpenModalRuns();
  if (!openRuns.length) return { reaped: 0, kept: 0 };
  const state = readModalConfig();
  const environment = state.enabled && state.ok
    ? state.config.environment
    : process.env.ALIGNMENT_MODAL_ENVIRONMENT?.trim() || undefined;
  const now = clock.now();
  let reaped = 0;
  let kept = 0;
  for (const run of openRuns) {
    const row = sqlite.prepare(
      "SELECT json_extract(metadata,'$.status') AS status, json_extract(metadata,'$.bookJob.id') AS book_job_id, json_extract(metadata,'$.bookJob.hostId') AS host_id FROM alignment_working WHERE id=?",
    ).get(run.job_id) as { status: string | null; book_job_id: string | null; host_id: string | null } | undefined;
    const stillActiveOnModal = state.enabled && state.ok
      && !!row
      && (row.status === "queued" || row.status === "copying" || row.status === "processing")
      && row.book_job_id === run.worker_job_id
      && row.host_id === MODAL_HOST_ID;
    const maxAgeMs = state.enabled && state.ok ? (state.config.timeoutSeconds + 120) * 1000 : 1800 * 1000;
    const expired = now - run.started_at > maxAgeMs;
    if (stillActiveOnModal && !expired) {
      kept++;
      continue;
    }
    let handle: ModalSandboxHandle | null = null;
    if (run.sandbox_id) {
      try {
        handle = await modalTransport().connectSandbox({ environment }, run.sandbox_id);
      } catch (error) {
        // Sandbox may already have exited or credentials may be absent; record in server logs.
        console.warn(`alignment: orphan Modal sandbox ${run.sandbox_id} terminate skipped: ${(error as Error).message}`);
      }
    }
    const shutdown = await safeTerminate(handle, true);
    finishModalRun(run.id, expired ? "timed_out" : "orphaned", {
      shutdown,
      now: clock.now(),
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
  const store = (fields: Omit<AlignmentModalStatus, "activeRuns" | "reservedUsd" | "localMonthUsd" | "billingMonth">): AlignmentModalStatus => {
    const status: AlignmentModalStatus = {
      ...fields,
      activeRuns: ledger.activeRuns,
      reservedUsd: ledger.inFlightReservedUsd,
      localMonthUsd: ledger.localMonthUsd,
      billingMonth: ledger.billingMonth,
    };
    cachedStatus = { at: now, status };
    return status;
  };
  const state = readModalConfig();
  if (!state.enabled) {
    return store({
      enabled: false,
      ready: false,
      reason: "Modal cloud fallback is off (default).",
      workspace: null,
      gpu: null,
      monthlyCapUsd: 0,
      maxConcurrent: 0,
      meteredCostUsd: null,
      billedCostUsd: null,
      remainingUsd: null,
    });
  }
  if (!state.ok) {
    return store({
      enabled: true,
      ready: false,
      reason: state.reason,
      workspace: process.env.ALIGNMENT_MODAL_WORKSPACE?.trim() || null,
      gpu: process.env.ALIGNMENT_MODAL_GPU?.trim() || null,
      monthlyCapUsd: 0,
      maxConcurrent: 0,
      meteredCostUsd: null,
      billedCostUsd: null,
      remainingUsd: null,
    });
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
    return store({
      enabled: true,
      ready: false,
      reason: billingError,
      workspace: config.workspace,
      gpu: config.gpu,
      monthlyCapUsd: config.monthlyCapUsd,
      maxConcurrent: config.maxConcurrent,
      meteredCostUsd: null,
      billedCostUsd: null,
      remainingUsd: null,
    });
  }
  const check = evaluateModalBudget(config, billing, ledger);
  return store({
    enabled: true,
    ready: check.allowed || check.kind === "busy",
    reason: check.allowed ? null : check.reason,
    workspace: config.workspace,
    gpu: config.gpu,
    monthlyCapUsd: config.monthlyCapUsd,
    maxConcurrent: config.maxConcurrent,
    meteredCostUsd: billing.meteredCostUsd,
    billedCostUsd: billing.billedCostUsd,
    remainingUsd: check.remainingUsd,
  });
}
