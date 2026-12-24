import fs from "node:fs";
import { applyReruns, classifyBrowserRun } from "./scripts/known-failures.mjs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const { MODE: mode, PENDING, SECOND, SONDER_WEB_RUN: runId, SONDER_WEB_COUNT, SONDER_WEB_LEASES } = process.env;
const leases = SONDER_WEB_LEASES.split(",");
const count = Number(SONDER_WEB_COUNT);
const n = leases.length;
const report = JSON.parse(PENDING);
const { sha, distSha256 } = report;
const identity = { sha, distSha256, runId };
const target = process.argv[2];
const counters = `memory.swap.max=0 memory.peak=100 memory.swap.peak=0 pids.max=${target === "native" ? 768 : 1536} pids.peak=120 memory.events.oom=0 memory.events.oom_kill=0 memory.events.oom_group_kill=0 pids.events.max=0`;
if (target === "native") {
  console.error("lease=" + "b".repeat(32) + " run=" + runId + " sha=" + sha + " dist=" + distSha256);
  console.error("cpu.max=100000 100000");
  console.error("host=lisa arch=x86_64 memory.max=2147483648 " + counters);
} else if (target.endsWith(".log")) {
  const header = "batch=" + n + "/" + count + " run=" + runId + " sha=" + sha + " lease=" + leases.at(-1);
  fs.writeFileSync(target, header + "\ncpu.max=500000 100000\nhost=ao arch=aarch64 memory.max=6442450944 " + (mode === "missing-counters" ? "" : mode === "unsafe-counters" ? counters.replace("oom=0", "oom=1") : counters));
} else {
  const write = (name, data) => fs.writeFileSync(join(target, name), JSON.stringify(data));
  const cases = Array.from({ length: count }, (_, i) =>
    ({ project: "chromium", id: "parameter-" + i, file: "a.spec.ts", index: i + 1 }));
  const manifest = { ...identity, count, cases };
  write("browser-manifest.json", manifest);
  const browserManifestSha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  if (mode === "missing-probe") report.workerChecks.results.cpu = "missing";
  for (const stage of report.stages) stage.exitCode = Number(stage.status === "failed");
  const failed = report.failedStage === "browser";
  const browserBatches = leases.map((leaseId, i) => {
    const { index, ...item } = cases[i];
    return { ...identity, index, leaseId, exitCode: Number(failed),
      cases: [{ ...item, status: failed ? "unexpected" : "expected", attempts: [failed ? "failed" : "passed"] }] };
  });
  const specs = browserBatches.map(b => {
    const c = b.cases[0];
    return { id: c.id, title: c.id, line: 137, file: c.file, tests: [{ projectName: c.project, expectedStatus: "passed", status: c.status,
      results: [{ retry: 0, status: c.attempts[0] }] }] };
  });
  for (const [i, spec] of specs.entries()) {
    write("playwright-batch-" + (i + 1) + ".json", { suites: [{ specs: [spec] }], errors: [],
      stats: { expected: failed ? 0 : 1, unexpected: failed ? 1 : 0, skipped: 0, flaky: 0 } });
  }
  const merged = { config: { configFile: "/snapshot/playwright.config.ts", rootDir: "/snapshot/tests/e2e" },
    suites: specs.map(spec => ({ specs: [spec] })), errors: [], stats: { expected: failed ? 0 : n, unexpected: failed ? n : 0, skipped: 0, flaky: 0 } };
  write("playwright-results.json", merged);
  let gate = classifyBrowserRun({ entries: [], report: merged, stageExitCode: Number(failed) });
  if (failed && n === count) {
    const tests = gate.newFailures.map((test, i) => {
      const reportFile = "playwright-rerun-" + (i + 1) + ".json";
      write(reportFile, merged);
      return { ...test, reportFile, caseId: specs[i].id, outcome: "failed_again", exitCode: 1, durationMs: 1000 };
    });
    report.browserReruns = { tests };
    gate = applyReruns(gate, gate.newFailures.map(test => ({ test, report: merged })));
  }
  Object.assign(report, { runId, browserBatchCount: count, browserComplete: n === count, browserBatches, browserManifestSha256,
    browserFailures: { result: gate.result, new: gate.newFailures, known: gate.knownFailures, flaky: gate.flaky } });
  if (n < count) report.result = "awaiting_browser";
  if (mode !== "partial-report") write("check-report.json", report);
  if (mode === "truncated") fs.writeFileSync(join(target, "report.json"), "{");
  else if (mode !== "partial") write("report.json", mode === "conflict" ? JSON.parse(SECOND) : report);
  fs.writeFileSync(join(target, "dist.tar"), "build");
  if (mode.startsWith("partial")) process.exitCode = 1;
}
