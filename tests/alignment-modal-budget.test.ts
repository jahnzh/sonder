import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir } from "./temp-dir.ts";

const temp = tempDir("sonder-modal-budget-");
process.env.DATA_DIR = join(temp, "db");
process.env.MEDIA_ROOT = join(temp, "media");
process.env.REQUIRE_MEDIA_MOUNT = "false";
process.env.NODE_ENV = "test";

const { sqlite } = await import("../server/db.ts");
const {
  HARD_MAX_MONTHLY_CAP_USD,
  HARD_MAX_TIMEOUT_SECONDS,
  attachModalSandbox,
  billingCycleStart,
  billingMonthKey,
  estimateRunCostUsd,
  evaluateModalBudget,
  findOpenModalRunForJob,
  finishModalRun,
  listOpenModalRuns,
  matchesBillingCycle,
  parseModalUsd,
  readModalConfig,
  readModalLedgerSummary,
  reserveModalRun,
  worstCaseJobCostUsd,
} = await import("../server/alignment-modal-budget.ts");

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    ALIGNMENT_MODAL_ENABLED: "1",
    ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED: "1",
    ALIGNMENT_MODAL_WORKSPACE: "sonder-starter",
    MODAL_TOKEN_ID: "ak-test",
    MODAL_TOKEN_SECRET: "as-test",
    ...overrides,
  };
}

beforeEach(() => {
  sqlite.exec("DELETE FROM alignment_modal_runs");
});

test("Modal fallback defaults off and fails closed when unconfigured or over hard bounds", () => {
  assert.deepEqual(readModalConfig({}), { enabled: false });
  assert.deepEqual(readModalConfig({ ALIGNMENT_MODAL_ENABLED: "0" }), { enabled: false });

  // Missing zero-net-spend confirmation
  const noZero = readModalConfig(validEnv({ ALIGNMENT_MODAL_ZERO_NET_SPEND_CONFIRMED: undefined }));
  assert.equal(noZero.enabled, true);
  assert.equal(noZero.ok, false);
  assert.match(noZero.reason, /zero net spend/i);

  // Missing workspace lock
  const noWs = readModalConfig(validEnv({ ALIGNMENT_MODAL_WORKSPACE: "" }));
  assert.equal(noWs.enabled && !noWs.ok, true);

  // Missing credentials (no env tokens and no modal.toml)
  const noCreds = readModalConfig(
    validEnv({ MODAL_TOKEN_ID: undefined, MODAL_TOKEN_SECRET: undefined }),
    () => false,
  );
  assert.equal(noCreds.enabled, true);
  assert.equal(noCreds.ok, false);
  assert.match(noCreds.reason, /credentials/i);

  // Accepts credentials via modal config file
  const fileCreds = readModalConfig(
    validEnv({ MODAL_TOKEN_ID: undefined, MODAL_TOKEN_SECRET: undefined, MODAL_CONFIG_PATH: "/tmp/mock.toml" }),
    (p) => p === "/tmp/mock.toml",
  );
  assert.equal(fileCreds.enabled && fileCreds.ok, true);

  // Disallowed / multi-GPU strings fail closed
  for (const gpu of ["H100", "L4:2", "A100-80GB"]) {
    const bad = readModalConfig(validEnv({ ALIGNMENT_MODAL_GPU: gpu }));
    assert.equal(bad.enabled && !bad.ok, true, `expected ${gpu} to fail closed`);
  }

  // Timeout above 30 min hard ceiling
  const overTimeout = readModalConfig(validEnv({ ALIGNMENT_MODAL_TIMEOUT_SECONDS: String(HARD_MAX_TIMEOUT_SECONDS + 1) }));
  assert.equal(overTimeout.enabled && !overTimeout.ok, true);

  // Concurrency above hard ceiling
  const overConc = readModalConfig(validEnv({ ALIGNMENT_MODAL_MAX_CONCURRENT: "11" }));
  assert.equal(overConc.enabled && !overConc.ok, true);

  // Valid config produces bounded defaults
  const ok = readModalConfig(validEnv());
  assert.equal(ok.enabled && ok.ok, true);
  if (ok.enabled && ok.ok) {
    assert.equal(ok.config.workspace, "sonder-starter");
    assert.equal(ok.config.gpu, "L4");
    assert.equal(ok.config.monthlyCapUsd, 20);
    assert.equal(ok.config.timeoutSeconds, 900);
    assert.equal(ok.config.maxConcurrent, 10);
  }
});

test("parseModalUsd and UTC billing cycle helpers reject malformed values", () => {
  assert.equal(parseModalUsd("0"), 0);
  assert.equal(parseModalUsd("0.00"), 0);
  assert.equal(parseModalUsd("14.2500"), 14.25);
  assert.equal(parseModalUsd("-30.00"), -30);
  for (const bad of ["", "NaN", "Infinity", "$5.00", "1e2", "1.2.3", null, undefined, 5]) {
    assert.equal(parseModalUsd(bad), null, `expected ${String(bad)} to be rejected`);
  }
  const ts = Date.UTC(2026, 11, 15, 18, 30, 0);
  const start = billingCycleStart(ts);
  const end = new Date(Date.UTC(2027, 0, 1));
  assert.equal(matchesBillingCycle(start, end, ts), true);
  assert.equal(matchesBillingCycle(undefined, end, ts), false);
  assert.equal(matchesBillingCycle(start, undefined, ts), false);
  assert.equal(matchesBillingCycle(new Date(0), end, ts), false);
  assert.equal(matchesBillingCycle(start, new Date(ts + 1), ts), false);
  assert.equal(billingMonthKey(ts), "2026-12");
  assert.equal(billingCycleStart(ts).toISOString(), "2026-12-01T00:00:00.000Z");
});

test("Modal accepts a $30 monthly override and fails closed outside the decimal range", () => {
  assert.equal(HARD_MAX_MONTHLY_CAP_USD, 30);
  for (const amount of ["", " "]) {
    const parsed = readModalConfig(validEnv({ ALIGNMENT_MODAL_MONTHLY_CAP_USD: amount }));
    assert.ok(parsed.enabled && parsed.ok);
    assert.equal(parsed.config.monthlyCapUsd, 20);
  }
  for (const amount of [".5", "0.50", "25", "29.99", "30", "30.00"]) {
    const parsed = readModalConfig(validEnv({ ALIGNMENT_MODAL_MONTHLY_CAP_USD: amount }));
    assert.ok(parsed.enabled && parsed.ok, amount);
    assert.equal(parsed.config.monthlyCapUsd, Number(amount));
  }
  for (const amount of ["0.49", "0.49999999999999999", "30.000000000000001", "30.0001", "31", "NaN", "Infinity", "30usd", "0x1e", "3e1"]) {
    const parsed = readModalConfig(validEnv({ ALIGNMENT_MODAL_MONTHLY_CAP_USD: amount }));
    assert.ok(parsed.enabled && !parsed.ok, amount);
    assert.match(parsed.reason, /ALIGNMENT_MODAL_MONTHLY_CAP_USD/);
  }
});

test("a $30 cap counts existing usage and reservations before admitting another job", () => {
  const parsed = readModalConfig(validEnv({ ALIGNMENT_MODAL_MONTHLY_CAP_USD: "30" }));
  assert.ok(parsed.enabled && parsed.ok);
  const now = Date.UTC(2026, 11, 28);
  const billing = { workspace: "sonder-starter", meteredCostUsd: 24.23762831, billedCostUsd: 0, checkedAt: now };
  const first = reserveModalRun(parsed.config, billing, { jobId: "j1", workerJobId: "w1", now });
  assert.ok(first.ok);
  assert.equal(first.run.reserved_usd, 0.375);
  assert.equal(first.remainingUsd, 5.3874);

  const ledger = readModalLedgerSummary(now);
  const second = { jobId: "j2", workerJobId: "w2", now };
  const over = reserveModalRun(parsed.config, { ...billing, meteredCostUsd: 29.25001 }, second);
  assert.ok(!over.ok && over.kind === "exhausted");
  assert.equal(listOpenModalRuns().length, 1);
  const exact = reserveModalRun(parsed.config, { ...billing, meteredCostUsd: 29.25 }, second);
  assert.ok(exact.ok);
  assert.equal(exact.remainingUsd, 0);
  const billed = evaluateModalBudget(parsed.config, { ...billing, billedCostUsd: 0.01 }, ledger);
  assert.ok(!billed.allowed && billed.kind === "billed");
});

test("fractional reservations retain their full cost across an uncertain hold and billing lag", () => {
  const parsed = readModalConfig(validEnv({ ALIGNMENT_MODAL_MONTHLY_CAP_USD: "30", ALIGNMENT_MODAL_TIMEOUT_SECONDS: "901" }));
  assert.ok(parsed.enabled && parsed.ok);
  const now = Date.UTC(2026, 11, 28);
  const billing = { workspace: "sonder-starter", meteredCostUsd: 29.24918, billedCostUsd: 0, checkedAt: now };
  const first = reserveModalRun(parsed.config, billing, { jobId: "j1", workerJobId: "w1", now });
  assert.ok(first.ok);
  assert.equal(first.run.reserved_usd, 901 * 1.5 / 3600);
  const held = finishModalRun(first.run.id, "failed", { shutdown: "uncertain", now });
  assert.ok(held?.hold_until);
  for (const time of [now, held.hold_until]) {
    const next = reserveModalRun(parsed.config, { ...billing, checkedAt: time }, { jobId: "j2", workerJobId: "w2", now: time });
    assert.ok(!next.ok && next.kind === "exhausted");
  }
});

test("evaluateModalBudget halts on workspace mismatch, any non-zero billedCost, lag-adjusted spend, or concurrency", () => {
  const parsed = readModalConfig(validEnv({ ALIGNMENT_MODAL_MONTHLY_CAP_USD: "20", ALIGNMENT_MODAL_TIMEOUT_SECONDS: "900", ALIGNMENT_MODAL_MAX_CONCURRENT: "1" }));
  assert.equal(parsed.enabled && parsed.ok, true);
  const config = (parsed as { enabled: true; ok: true; config: any }).config;
  const reservation = worstCaseJobCostUsd("L4", 900); // $0.375
  assert.equal(reservation, 0.375);

  const emptyLedger = { billingMonth: "2026-12", activeRuns: 0, uncertainRuns: 0, inFlightReservedUsd: 0, recentSettledUsd: 0, localMonthUsd: 0 };

  // Workspace mismatch fails closed
  const wrongWs = evaluateModalBudget(config, { workspace: "paid-prod", meteredCostUsd: 0, billedCostUsd: 0, checkedAt: Date.UTC(2026, 11, 1) }, emptyLedger);
  assert.equal(wrongWs.allowed, false);
  assert.equal(!wrongWs.allowed && wrongWs.kind, "workspace");

  // Non-zero net billedCost halts immediately even if meteredCost looks low
  const billed = evaluateModalBudget(config, { workspace: "sonder-starter", meteredCostUsd: 1, billedCostUsd: 0.01, checkedAt: Date.UTC(2026, 11, 1) }, emptyLedger);
  assert.equal(billed.allowed, false);
  assert.equal(!billed.allowed && billed.kind, "billed");

  // Exhausted when metered + recent lag buffer + reservation > monthlyCapUsd
  const lagExhausted = evaluateModalBudget(
    config,
    { workspace: "sonder-starter", meteredCostUsd: 19.2, billedCostUsd: 0, checkedAt: Date.UTC(2026, 11, 1) },
    { ...emptyLedger, recentSettledUsd: 0.5 },
  );
  assert.equal(lagExhausted.allowed, false);
  assert.equal(!lagExhausted.allowed && lagExhausted.kind, "exhausted");

  // Concurrency busy when budget still has room
  const busy = evaluateModalBudget(
    config,
    { workspace: "sonder-starter", meteredCostUsd: 5, billedCostUsd: 0, checkedAt: Date.UTC(2026, 11, 1) },
    { ...emptyLedger, activeRuns: 1, inFlightReservedUsd: reservation, localMonthUsd: reservation },
  );
  assert.equal(busy.allowed, false);
  assert.equal(!busy.allowed && busy.kind, "busy");

  // Allowed when within budget and concurrency
  const allowed = evaluateModalBudget(
    config,
    { workspace: "sonder-starter", meteredCostUsd: 10, billedCostUsd: 0, checkedAt: Date.UTC(2026, 11, 1) },
    emptyLedger,
  );
  assert.equal(allowed.allowed, true);
  if (allowed.allowed) {
    assert.equal(allowed.reservationUsd, reservation);
    assert.equal(allowed.remainingUsd, 10);
  }
});

test("atomic ledger reservation enforces concurrency, billing lag protection, and reconciliation", () => {
  const parsed = readModalConfig(validEnv({
    ALIGNMENT_MODAL_MONTHLY_CAP_USD: "1.0",
    ALIGNMENT_MODAL_TIMEOUT_SECONDS: "900",
    ALIGNMENT_MODAL_MAX_CONCURRENT: "2",
  }));
  assert.equal(parsed.enabled && parsed.ok, true);
  const config = (parsed as { enabled: true; ok: true; config: any }).config;
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const billing = { workspace: "sonder-starter", meteredCostUsd: 0, billedCostUsd: 0, checkedAt: now };

  // Reserve 1 ($0.375)
  const r1 = reserveModalRun(config, billing, { jobId: "j1", workerJobId: "j1-g1", now });
  assert.equal(r1.ok, true);
  if (!r1.ok) throw new Error("expected r1");
  assert.equal(findOpenModalRunForJob("j1", "j1-g1")?.id, r1.run.id);

  // Reserve 2 ($0.375 -> total reserved $0.75 <= $1.00)
  const r2 = reserveModalRun(config, billing, { jobId: "j2", workerJobId: "j2-g1", now: now + 1000 });
  assert.equal(r2.ok, true);
  if (!r2.ok) throw new Error("expected r2");
  assert.equal(listOpenModalRuns().length, 2);

  // Reserve 3 would push effective spend to $1.125 > $1.00 -> exhausted (checked before concurrency)
  const r3 = reserveModalRun(config, billing, { jobId: "j3", workerJobId: "j3-g1", now: now + 2000 });
  assert.equal(r3.ok, false);
  assert.equal(!r3.ok && r3.kind, "exhausted");

  // Run 1 failed before sandbox creation -> estimated cost is $0
  const finished1 = finishModalRun(r1.run.id, "failed", { shutdown: "not_started", now: now + 60_000, error: "create failed" });
  assert.equal(finished1?.estimated_usd, 0);

  // Run 2 attached a sandbox and ran for 120 seconds -> estimated cost ~ $0.05
  attachModalSandbox(r2.run.id, "sb-test-2");
  const finished2 = finishModalRun(r2.run.id, "done", { shutdown: "terminated", now: now + 121_000 });
  assert.equal(finished2?.estimated_usd, estimateRunCostUsd("L4", 120_000));
  assert.ok((finished2?.estimated_usd ?? 0) > 0 && (finished2?.estimated_usd ?? 1) < r2.run.reserved_usd);

  const summary = readModalLedgerSummary(now + 122_000);
  assert.equal(summary.activeRuns, 0);
  assert.equal(summary.inFlightReservedUsd, 0);
  assert.equal(summary.recentSettledUsd, finished2?.estimated_usd);
  assert.equal(summary.localMonthUsd, finished2?.estimated_usd);
});

test("UTC rollover preserves open runs and uncertain shutdowns through timeout and billing lag", () => {
  const state = readModalConfig(validEnv({ ALIGNMENT_MODAL_MAX_CONCURRENT: "1" }));
  if (!state.enabled || !state.ok) throw new Error("missing config");
  const { config } = state;
  const midnight = Date.UTC(2027, 0, 1);
  const billing = { workspace: config.workspace, meteredCostUsd: 0, billedCostUsd: 0, checkedAt: midnight - 2000 };
  const job = { jobId: "rollover", workerJobId: "first", now: billing.checkedAt };
  const run = reserveModalRun(config, billing, job);
  if (!run.ok) throw new Error(run.reason);
  const amount = run.run.reserved_usd;
  assert.equal(readModalLedgerSummary(midnight).inFlightReservedUsd, amount);
  const stale = reserveModalRun(config, billing, { ...job, now: midnight });
  assert.equal(!stale.ok && stale.kind, "cycle");
  const current = { ...billing, checkedAt: midnight };
  const busy = reserveModalRun(config, current, { ...job, now: midnight });
  assert.equal(!busy.ok && busy.kind, "busy");

  // Lost create response just before midnight. The previous month's hold still applies.
  const closed = finishModalRun(run.run.id, "failed", { shutdown: "uncertain", now: midnight - 1 });
  const expires = midnight - 1 + HARD_MAX_TIMEOUT_SECONDS * 1000;
  const held = reserveModalRun(config, current, { ...job, now: midnight });
  assert.equal(!held.ok && held.kind, "uncertain");
  assert.equal(closed?.hold_until, expires);
  assert.equal(closed?.estimated_usd, amount);
  assert.equal(listOpenModalRuns().length, 0);
  assert.deepEqual(readModalLedgerSummary(expires - 1), {
    billingMonth: "2027-01", activeRuns: 1, uncertainRuns: 1, inFlightReservedUsd: amount, recentSettledUsd: 0, localMonthUsd: amount,
  });
  assert.deepEqual(readModalLedgerSummary(expires), {
    billingMonth: "2027-01", activeRuns: 0, uncertainRuns: 0, inFlightReservedUsd: 0, recentSettledUsd: amount, localMonthUsd: amount,
  });
  const later = readModalLedgerSummary(expires + 16 * 60_000);
  assert.equal(later.localMonthUsd, amount);
  assert.equal(later.recentSettledUsd, 0);
  assert.equal(readModalLedgerSummary(Date.UTC(2027, 1, 1)).localMonthUsd, 0);
});

test("a confirmed run straddling UTC midnight remains in the new month's local total", () => {
  const state = readModalConfig(validEnv());
  if (!state.enabled || !state.ok) throw new Error("missing config");
  const midnight = Date.UTC(2027, 0, 1);
  const now = midnight - 60_000;
  const billing = { workspace: state.config.workspace, meteredCostUsd: 0, billedCostUsd: 0, checkedAt: now };
  const run = reserveModalRun(state.config, billing, { jobId: "overnight", workerJobId: "first", now });
  if (!run.ok) throw new Error(run.reason);
  attachModalSandbox(run.run.id, "sb-overnight");
  finishModalRun(run.run.id, "done", { shutdown: "terminated", now: midnight + 60_000 });
  const ledger = readModalLedgerSummary(midnight + 3_600_000);
  assert.equal(ledger.activeRuns, 0);
  assert.equal(ledger.recentSettledUsd, 0);
  assert.equal(ledger.localMonthUsd, estimateRunCostUsd("L4", 120_000));
});
