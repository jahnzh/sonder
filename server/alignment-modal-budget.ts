/**
 * Configuration, fail-closed billing policy, and durable spend ledger for Modal cloud GPU fallback (#1001).
 *
 * Defense-in-depth against exceeding Modal's $30/month Starter free credits:
 * 1. Default OFF (`ALIGNMENT_MODAL_ENABLED` must be `"1"`).
 * 2. Requires explicit owner confirmation that a $0 net spend limit is configured on the Modal workspace
 *    (`ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1`) plus an explicit workspace name lock (`ALIGNMENT_MODAL_WORKSPACE`).
 * 3. Hard-caps the monthly usage budget at $30 (default $20), per-job timeout at
 *    30 minutes, concurrency at 10, and GPU selection to a pinned allowlist with conservative hourly rates.
 * 4. Fails closed if Modal's live `WorkspaceBillingSummary` cannot be read, if the token's workspace mismatches, if
 *    the billing period differs, active or uncertain runs fill all slots,
 *    Modal reports any non-zero `billedCost`, or if `max(metered + in-flight + recent-unsettled, localLedger) +
 *    worstCaseJobCost` exceeds the monthly cap.
 * 5. Reserves each run atomically inside a SQLite IMMEDIATE transaction before any Sandbox is created.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sqlite } from "./db.ts";

export const MODAL_HOST_ID = "modal" as const;

export const HARD_MAX_MONTHLY_CAP_USD = 30;
export const DEFAULT_MONTHLY_CAP_USD = 20;
export const MIN_TIMEOUT_SECONDS = 60;
export const DEFAULT_TIMEOUT_SECONDS = 900;
export const HARD_MAX_TIMEOUT_SECONDS = 1800;
export const MIN_IDLE_TIMEOUT_SECONDS = 60;
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 180;
export const HARD_MAX_IDLE_TIMEOUT_SECONDS = 600;
export const DEFAULT_MAX_CONCURRENT = 10;
export const HARD_MAX_CONCURRENT = 10;
export const DEFAULT_MAX_UPLOAD_MIB = 1536;
export const HARD_MAX_UPLOAD_MIB = 4096;
export const DEFAULT_MAX_AUDIO_HOURS = 48;
export const HARD_MAX_AUDIO_HOURS = 100;
export const DEFAULT_MODAL_APP = "sonder-alignment";
export const DEFAULT_MODAL_IMAGE = "sonder-alignment-worker:latest";
export const DEFAULT_MODAL_GPU = "L4";
export const DEFAULT_MODAL_CPU = 4;
export const DEFAULT_MODAL_MEMORY_MIB = 16384;
/** Recent finished runs stay added on top of Modal's meteredCost for 15 min to cover billing summary lag. */
export const RECENT_SETTLED_WINDOW_MS = 15 * 60_000;

/**
 * Conservative USD/hour rates (GPU + 4 vCPU + 16 GiB RAM + ~30% safety buffer).
 * Unknown or multi-GPU specs are refused so a misconfiguration cannot burn credits unexpectedly.
 */
export const MODAL_GPU_HOURLY_USD = {
  T4: 1.2,
  L4: 1.5,
  A10G: 1.9,
  L40S: 3.0,
} as const;

export type ModalGpuType = keyof typeof MODAL_GPU_HOURLY_USD;

export type ModalFallbackConfig = {
  workspace: string;
  environment?: string;
  appName: string;
  imageName: string;
  gpu: ModalGpuType;
  cpu: number;
  memoryMiB: number;
  monthlyCapUsd: number;
  timeoutSeconds: number;
  idleTimeoutSeconds: number;
  maxConcurrent: number;
  maxUploadBytes: number;
  maxAudioSeconds: number;
};

export type ModalConfigState =
  | { enabled: false }
  | { enabled: true; ok: false; reason: string }
  | { enabled: true; ok: true; config: ModalFallbackConfig };

export type ModalBillingSnapshot = {
  workspace: string;
  meteredCostUsd: number;
  billedCostUsd: number;
  checkedAt: number;
};

export type ModalRunStatus = "starting" | "running" | "done" | "failed" | "cancelled" | "timed_out" | "orphaned";

export type ModalRunRow = {
  id: string;
  job_id: string;
  worker_job_id: string;
  sandbox_id: string | null;
  billing_month: string;
  workspace: string;
  gpu: string;
  status: ModalRunStatus;
  reserved_usd: number;
  estimated_usd: number;
  started_at: number;
  finished_at: number | null;
  hold_until: number | null;
  error: string | null;
};

export type ModalLedgerSummary = {
  billingMonth: string;
  activeRuns: number;
  uncertainRuns: number;
  inFlightReservedUsd: number;
  recentSettledUsd: number;
  localMonthUsd: number;
};

export type ModalBudgetCheck =
  | { allowed: true; effectiveSpendUsd: number; remainingUsd: number; reservationUsd: number }
  | { allowed: false; kind: "exhausted" | "billed" | "workspace" | "busy" | "cycle" | "uncertain"; reason: string; effectiveSpendUsd: number; remainingUsd: number };

export function modalFallbackEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.ALIGNMENT_MODAL_ENABLED === "1";
}

function hasModalCredentials(env: NodeJS.ProcessEnv, fileExists: (path: string) => boolean) {
  const tokenId = env.MODAL_TOKEN_ID?.trim();
  const tokenSecret = env.MODAL_TOKEN_SECRET?.trim();
  if (tokenId && tokenSecret) return true;
  const configPath = env.MODAL_CONFIG_PATH?.trim() || join(homedir(), ".modal.toml");
  return fileExists(configPath);
}

/** Check decimal bounds before conversion can round a value just outside the range onto a limit. */
function monthlyCap(raw: string | undefined) {
  const value = raw?.trim();
  if (!value) return DEFAULT_MONTHLY_CAP_USD;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  const dollars = BigInt(whole || "0");
  if (dollars === 0n && !/^[5-9]/.test(fraction)) return null;
  const ceiling = BigInt(HARD_MAX_MONTHLY_CAP_USD);
  if (dollars > ceiling || (dollars === ceiling && /[1-9]/.test(fraction))) return null;
  return Number(value);
}

function parseBoundedNumber(raw: string | undefined, fallback: number, min: number, max: number, label: string, integer = false) {
  if (raw === undefined || !raw.trim()) return { ok: true as const, value: fallback };
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    return { ok: false as const, reason: `${label} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}.` };
  return { ok: true as const, value };
}

/**
 * Reads and validates Modal fallback settings. Default is OFF. When enabled, every safety requirement is enforced
 * fail-closed: zero net spend confirmation, explicit workspace lock, credentials, GPU allowlist, and hard bounds.
 */
export function readModalConfig(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): ModalConfigState {
  if (!modalFallbackEnabled(env)) return { enabled: false };
  if (env.ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED !== "1") {
    return {
      enabled: true,
      ok: false,
      reason: "Modal zero net spend limit is not confirmed. Set a $0 net spend limit in Modal billing settings, then set ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED=1.",
    };
  }
  const workspace = env.ALIGNMENT_MODAL_WORKSPACE?.trim() ?? "";
  if (!workspace) {
    return {
      enabled: true,
      ok: false,
      reason: "ALIGNMENT_MODAL_WORKSPACE must name the dedicated Modal Starter workspace.",
    };
  }
  if (!hasModalCredentials(env, fileExists)) {
    return {
      enabled: true,
      ok: false,
      reason: "Modal credentials are missing (set MODAL_TOKEN_ID and MODAL_TOKEN_SECRET or configure ~/.modal.toml).",
    };
  }
  const gpuRaw = (env.ALIGNMENT_MODAL_GPU?.trim() || DEFAULT_MODAL_GPU).toUpperCase();
  if (!(gpuRaw in MODAL_GPU_HOURLY_USD)) {
    return {
      enabled: true,
      ok: false,
      reason: `ALIGNMENT_MODAL_GPU must be one of ${Object.keys(MODAL_GPU_HOURLY_USD).join(", ")} (got ${gpuRaw}).`,
    };
  }
  const gpu = gpuRaw as ModalGpuType;
  const monthlyCapUsd = monthlyCap(env.ALIGNMENT_MODAL_MONTHLY_CAP_USD);
  if (monthlyCapUsd === null) {
    return {
      enabled: true,
      ok: false,
      reason: `ALIGNMENT_MODAL_MONTHLY_CAP_USD must be a decimal amount between 0.5 and ${HARD_MAX_MONTHLY_CAP_USD}.`,
    };
  }
  const timeout = parseBoundedNumber(
    env.ALIGNMENT_MODAL_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, HARD_MAX_TIMEOUT_SECONDS,
    "ALIGNMENT_MODAL_TIMEOUT_SECONDS", true,
  );
  if (!timeout.ok) return { enabled: true, ok: false, reason: timeout.reason };
  const idle = parseBoundedNumber(
    env.ALIGNMENT_MODAL_IDLE_TIMEOUT_SECONDS, DEFAULT_IDLE_TIMEOUT_SECONDS, MIN_IDLE_TIMEOUT_SECONDS, HARD_MAX_IDLE_TIMEOUT_SECONDS,
    "ALIGNMENT_MODAL_IDLE_TIMEOUT_SECONDS", true,
  );
  if (!idle.ok) return { enabled: true, ok: false, reason: idle.reason };
  const maxConcurrent = parseBoundedNumber(
    env.ALIGNMENT_MODAL_MAX_CONCURRENT, DEFAULT_MAX_CONCURRENT, 1, HARD_MAX_CONCURRENT,
    "ALIGNMENT_MODAL_MAX_CONCURRENT", true,
  );
  if (!maxConcurrent.ok) return { enabled: true, ok: false, reason: maxConcurrent.reason };
  const maxUploadMiB = parseBoundedNumber(
    env.ALIGNMENT_MODAL_MAX_UPLOAD_MIB, DEFAULT_MAX_UPLOAD_MIB, 1, HARD_MAX_UPLOAD_MIB,
    "ALIGNMENT_MODAL_MAX_UPLOAD_MIB", true,
  );
  if (!maxUploadMiB.ok) return { enabled: true, ok: false, reason: maxUploadMiB.reason };
  const maxAudioHours = parseBoundedNumber(
    env.ALIGNMENT_MODAL_MAX_AUDIO_HOURS, DEFAULT_MAX_AUDIO_HOURS, 1, HARD_MAX_AUDIO_HOURS,
    "ALIGNMENT_MODAL_MAX_AUDIO_HOURS",
  );
  if (!maxAudioHours.ok) return { enabled: true, ok: false, reason: maxAudioHours.reason };
  const appName = env.ALIGNMENT_MODAL_APP?.trim() || DEFAULT_MODAL_APP;
  const imageName = env.ALIGNMENT_MODAL_IMAGE?.trim() || DEFAULT_MODAL_IMAGE;
  const environment = env.ALIGNMENT_MODAL_ENVIRONMENT?.trim() || undefined;
  return {
    enabled: true,
    ok: true,
    config: {
      workspace,
      environment,
      appName,
      imageName,
      gpu,
      cpu: DEFAULT_MODAL_CPU,
      memoryMiB: DEFAULT_MODAL_MEMORY_MIB,
      monthlyCapUsd,
      timeoutSeconds: timeout.value,
      idleTimeoutSeconds: Math.min(idle.value, timeout.value),
      maxConcurrent: maxConcurrent.value,
      maxUploadBytes: maxUploadMiB.value * 1024 * 1024,
      maxAudioSeconds: maxAudioHours.value * 3600,
    },
  };
}

/** Strictly parses a decimal USD string from Modal's billing protobuf; rejects NaN, empty, or garbage. */
export function parseModalUsd(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** UTC billing cycle key (`YYYY-MM`), matching Modal's UTC month-aligned billing summaries. */
export function billingMonthKey(now = Date.now()) {
  const date = new Date(now);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Start of the current UTC billing month (`YYYY-MM-01T00:00:00.000Z`). */
export function billingCycleStart(now = Date.now()) {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
}

/** The workspace RPC reports a complete UTC billing interval, including the next month boundary. */
export function matchesBillingCycle(start: Date | undefined, end: Date | undefined, now: number) {
  const expected = billingCycleStart(now);
  if (start?.getTime() !== expected.getTime()) return false;
  expected.setUTCMonth(expected.getUTCMonth() + 1);
  return end?.getTime() === expected.getTime();
}

export function roundUsd(value: number) {
  return Math.round(Math.max(0, value) * 10_000) / 10_000;
}

export function gpuHourlyRate(gpu: string) {
  return gpu in MODAL_GPU_HOURLY_USD
    ? MODAL_GPU_HOURLY_USD[gpu as ModalGpuType]
    : MODAL_GPU_HOURLY_USD.L40S;
}

/** Worst-case cost reservation for one Sandbox bounded by `timeoutSeconds`. */
export function worstCaseJobCostUsd(gpu: ModalGpuType, timeoutSeconds: number) {
  return (timeoutSeconds * MODAL_GPU_HOURLY_USD[gpu]) / 3600;
}

/** Conservative cost estimate from actual Sandbox wall-clock runtime. */
export function estimateRunCostUsd(gpu: string, elapsedMs: number) {
  if (!(elapsedMs > 0)) return 0;
  return (elapsedMs * gpuHourlyRate(gpu)) / 3_600_000;
}

export function readModalLedgerSummary(now = Date.now()): ModalLedgerSummary {
  const billingMonth = billingMonthKey(now);
  const recentCutoff = now - RECENT_SETTLED_WINDOW_MS;
  // Charge the full amount to both months for runs spanning midnight UTC.
  // An uncertain stop occupies one slot until its hold expires, then enters the usual lag window.
  const row = sqlite.prepare(`
    WITH runs AS (
      SELECT reserved_usd, estimated_usd, hold_until, COALESCE(hold_until, finished_at) AS settled_at,
        (status IN ('starting','running') OR COALESCE(hold_until, 0) > @now) AS active
      FROM alignment_modal_runs
      WHERE billing_month = @billingMonth OR status IN ('starting','running')
        OR COALESCE(hold_until, finished_at) >= @monthStart
    )
    SELECT
      SUM(active) AS active_runs,
      COUNT(*) FILTER (WHERE hold_until > @now) AS uncertain_runs,
      COALESCE(SUM(CASE WHEN active THEN reserved_usd ELSE 0 END), 0) AS in_flight_reserved,
      COALESCE(SUM(CASE WHEN NOT active AND settled_at >= @recentCutoff THEN estimated_usd ELSE 0 END), 0) AS recent_settled,
      COALESCE(SUM(CASE WHEN active THEN reserved_usd ELSE estimated_usd END), 0) AS local_month
    FROM runs
  `).get({ now, billingMonth, monthStart: billingCycleStart(now).getTime(), recentCutoff }) as {
    active_runs: number | null;
    uncertain_runs: number;
    in_flight_reserved: number;
    recent_settled: number;
    local_month: number;
  };
  return {
    billingMonth,
    activeRuns: row.active_runs ?? 0,
    uncertainRuns: row.uncertain_runs,
    inFlightReservedUsd: row.in_flight_reserved,
    recentSettledUsd: row.recent_settled,
    localMonthUsd: row.local_month,
  };
}

/**
 * Pure spend evaluation combining Modal's live billing summary and Sonder's local SQLite ledger.
 * Always fails closed on workspace mismatch, non-zero net billed spend, or insufficient headroom for the worst-case job.
 */
export function evaluateModalBudget(
  config: ModalFallbackConfig,
  billing: ModalBillingSnapshot,
  ledger: ModalLedgerSummary,
): ModalBudgetCheck {
  const reservationUsd = worstCaseJobCostUsd(config.gpu, config.timeoutSeconds);
  // Keep the full metered and ledger precision through admission, including uncertain holds.
  const effectiveSpendUsd = Math.max(
    billing.meteredCostUsd + ledger.inFlightReservedUsd + ledger.recentSettledUsd,
    ledger.localMonthUsd,
  );
  const remainingUsd = roundUsd(Math.max(0, config.monthlyCapUsd - effectiveSpendUsd));
  if (billing.workspace !== config.workspace) {
    return {
      allowed: false,
      kind: "workspace",
      reason: `Modal token belongs to workspace "${billing.workspace}", expected "${config.workspace}".`,
      effectiveSpendUsd,
      remainingUsd,
    };
  }
  if (billingMonthKey(billing.checkedAt) !== ledger.billingMonth) {
    return {
      allowed: false,
      kind: "cycle",
      reason: "Modal billing check belongs to a different billing month.",
      effectiveSpendUsd,
      remainingUsd: 0,
    };
  }
  if (billing.billedCostUsd > 0) {
    return {
      allowed: false,
      kind: "billed",
      reason: `Modal reports non-zero net billed spend ($${billing.billedCostUsd.toFixed(2)}); cloud fallback is halted to protect free credits.`,
      effectiveSpendUsd,
      remainingUsd: 0,
    };
  }
  if (!(effectiveSpendUsd + reservationUsd <= config.monthlyCapUsd)) {
    return {
      allowed: false,
      kind: "exhausted",
      reason: `Modal monthly credit budget reached ($${effectiveSpendUsd.toFixed(2)} used/reserved of $${config.monthlyCapUsd.toFixed(2)} cap; next job reserves $${reservationUsd.toFixed(2)}).`,
      effectiveSpendUsd,
      remainingUsd,
    };
  }
  if (ledger.activeRuns >= config.maxConcurrent) {
    const blockedByHold = ledger.activeRuns - ledger.uncertainRuns < config.maxConcurrent;
    return {
      allowed: false,
      kind: blockedByHold ? "uncertain" : "busy",
      reason: blockedByHold
        ? "Modal concurrency limit reached while waiting for uncertain sandboxes to expire."
        : `Modal concurrency limit reached (${ledger.activeRuns}/${config.maxConcurrent} active).`,
      effectiveSpendUsd,
      remainingUsd,
    };
  }
  return { allowed: true, effectiveSpendUsd, remainingUsd, reservationUsd };
}

export type ReserveModalRunResult =
  | { ok: true; run: ModalRunRow; remainingUsd: number }
  | { ok: false; kind: "exhausted" | "billed" | "workspace" | "busy" | "cycle" | "uncertain"; reason: string };

/**
 * Atomically checks budget + concurrency and inserts a `starting` ledger row before any Modal Sandbox is created.
 * Two concurrent jobs cannot race past either the monthly cap or `maxConcurrent`.
 */
export function reserveModalRun(
  config: ModalFallbackConfig,
  billing: ModalBillingSnapshot,
  input: { jobId: string; workerJobId: string; now?: number },
): ReserveModalRunResult {
  const now = input.now ?? Date.now();
  return sqlite.transaction((): ReserveModalRunResult => {
    const ledger = readModalLedgerSummary(now);
    const check = evaluateModalBudget(config, billing, ledger);
    if (!check.allowed) {
      return { ok: false, kind: check.kind, reason: check.reason };
    }
    const row: ModalRunRow = {
      id: randomUUID(),
      job_id: input.jobId,
      worker_job_id: input.workerJobId,
      sandbox_id: null,
      billing_month: ledger.billingMonth,
      workspace: config.workspace,
      gpu: config.gpu,
      status: "starting",
      reserved_usd: check.reservationUsd,
      estimated_usd: 0,
      started_at: now,
      finished_at: null,
      hold_until: null,
      error: null,
    };
    sqlite.prepare(`
      INSERT INTO alignment_modal_runs(
        id, job_id, worker_job_id, sandbox_id, billing_month, workspace, gpu,
        status, reserved_usd, estimated_usd, started_at, finished_at, error
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.job_id, row.worker_job_id, row.sandbox_id, row.billing_month, row.workspace, row.gpu,
      row.status, row.reserved_usd, row.estimated_usd, row.started_at, row.finished_at, row.error,
    );
    return { ok: true, run: row, remainingUsd: roundUsd(config.monthlyCapUsd - check.effectiveSpendUsd - check.reservationUsd) };
  }).immediate();
}

export function attachModalSandbox(runId: string, sandboxId: string) {
  sqlite.prepare(
    "UPDATE alignment_modal_runs SET sandbox_id=?, status='running' WHERE id=? AND status IN ('starting','running')",
  ).run(sandboxId, runId);
}

/** Only release unused credit when we know the sandbox stopped or creation was never attempted. */
export function finishModalRun(
  runId: string,
  status: Exclude<ModalRunStatus, "starting" | "running">,
  options: { shutdown: "not_started" | "terminated" | "uncertain"; now?: number; error?: string | null },
) {
  const now = options.now ?? Date.now();
  const row = sqlite.prepare("SELECT * FROM alignment_modal_runs WHERE id=?").get(runId) as ModalRunRow | undefined;
  if (!row || (row.status !== "starting" && row.status !== "running")) return row ?? null;
  // A lost create reply can leave a billable sandbox without an ID. Use the hard timeout
  // even after a restart with a shorter configured timeout.
  const holdUntil = options.shutdown === "uncertain" ? now + HARD_MAX_TIMEOUT_SECONDS * 1000 : null;
  const estimatedUsd = holdUntil !== null ? row.reserved_usd
    : options.shutdown === "not_started" ? 0
    : Math.min(row.reserved_usd, estimateRunCostUsd(row.gpu, now - row.started_at));
  const error = options.error ? options.error.slice(0, 500) : null;
  sqlite.prepare(
    "UPDATE alignment_modal_runs SET status=?, estimated_usd=?, finished_at=?, hold_until=?, error=? WHERE id=?",
  ).run(status, estimatedUsd, now, holdUntil, error, runId);
  return { ...row, status, estimated_usd: estimatedUsd, finished_at: now, hold_until: holdUntil, error } as ModalRunRow;
}

export function findOpenModalRunForJob(jobId: string, workerJobId: string) {
  return sqlite.prepare(
    "SELECT * FROM alignment_modal_runs WHERE job_id=? AND worker_job_id=? AND status IN ('starting','running') ORDER BY started_at DESC LIMIT 1",
  ).get(jobId, workerJobId) as ModalRunRow | undefined;
}

/**
 * True if this job generation (`workerJobId`) has already attempted a Modal run (started, failed, timed out,
 * cancelled, etc.). Stored durably in SQLite so local-pool requeues (`PoolBusyError`) can never strip the record
 * and cause an unbounded cloud retry loop; Resume creates a new generation and starts a fresh round.
 */
export function hasModalAttemptForWorkerJob(jobId: string, workerJobId: string) {
  const row = sqlite.prepare(
    "SELECT 1 FROM alignment_modal_runs WHERE job_id=? AND worker_job_id=? LIMIT 1",
  ).get(jobId, workerJobId);
  return !!row;
}

export function listOpenModalRuns() {
  return sqlite.prepare(
    "SELECT * FROM alignment_modal_runs WHERE status IN ('starting','running') ORDER BY started_at ASC",
  ).all() as ModalRunRow[];
}
