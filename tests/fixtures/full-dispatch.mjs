import fs from "node:fs";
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
const counters = "memory.swap.max=0 memory.peak=100 memory.swap.peak=0 pids.max=768 pids.peak=120 memory.events.oom=0 memory.events.oom_kill=0 pids.events.max=0";
if (target === "native") {
  console.error("lease=" + "b".repeat(32) + " run=" + runId + " sha=" + sha + " dist=" + distSha256);
  console.error("cpu.max=100000 100000");
  console.error("host=lisa arch=x86_64 memory.max=2147483648 " + counters);
} else if (target.endsWith(".log")) {
  const header = "batch=" + n + "/" + count + " run=" + runId + " sha=" + sha + " lease=" + leases.at(-1);
  fs.writeFileSync(target, header + "\ncpu.max=500000 100000\nhost=ao arch=aarch64 memory.max=6442450944 " + (mode === "missing-counters" ? "" : counters));
} else {
  const write = (name, data) => fs.writeFileSync(join(target, name), JSON.stringify(data));
  const cases = Array.from({ length: count }, (_, i) =>
    ({ project: "chromium", id: "parameter-" + i, file: "a.spec.ts", index: i + 1 }));
  const manifest = { ...identity, count, cases };
  write("browser-manifest.json", manifest);
  const browserManifestSha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  const failed = report.failedStage === "browser";
  const browserBatches = leases.map((leaseId, i) => {
    const { index, ...item } = cases[i];
    return { ...identity, index, leaseId, exitCode: Number(failed),
      cases: [{ ...item, status: failed ? "unexpected" : "expected", attempts: [failed ? "failed" : "passed"] }] };
  });
  const specs = browserBatches.map(b => {
    const c = b.cases[0];
    return { id: c.id, file: c.file, tests: [{ projectName: c.project, expectedStatus: "passed", status: c.status,
      results: [{ retry: 0, status: c.attempts[0] }] }] };
  });
  for (const [i, spec] of specs.entries()) {
    write("playwright-batch-" + (i + 1) + ".json", { suites: [{ specs: [spec] }], errors: [],
      stats: { expected: failed ? 0 : 1, unexpected: failed ? 1 : 0, skipped: 0, flaky: 0 } });
  }
  write("playwright-results.json", { suites: [{ specs }], errors: [],
    stats: { expected: failed ? 0 : n, unexpected: failed ? n : 0, skipped: 0, flaky: 0 } });
  Object.assign(report, { runId, browserBatchCount: count, browserComplete: n === count, browserBatches, browserManifestSha256,
    browserFailures: { new: failed ? [{ project: "chromium" }] : [] } });
  if (n < count) report.result = "awaiting_browser";
  if (mode !== "partial-report") write("check-report.json", report);
  if (mode === "truncated") fs.writeFileSync(join(target, "report.json"), "{");
  else if (mode !== "partial") write("report.json", mode === "conflict" ? JSON.parse(SECOND) : report);
  fs.writeFileSync(join(target, "dist.tar"), "build");
  if (mode.startsWith("partial")) process.exitCode = 1;
}
