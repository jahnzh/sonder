// Only the coordinator may combine a pending web report and a native receipt.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeReportFiles } from "./check-local-support.mjs";
import { verify, verifyWeb } from "./ci-targets.mjs";

export function validateInput(plan, report, digest) {
  if (!plan.targets.includes("android") || report.ok !== false || report.result !== "awaiting_android" ||
      !["passed", "passed_with_flaky", "passed_with_known_failures", "failed"].includes(report.webResult) ||
      !report.runId || report.distSha256 !== digest ||
      !report.stages.some(stage => stage.name === "android-input" && stage.status === "passed") ||
      report.stages.some(stage => stage.name === "android")) {
    throw new Error("Missing or mismatched Android build input");
  }
  if (report.webResult === "failed" && plan.level !== "full") throw new Error("Failed land check");
  // Check every original selection and worker probe before taking another lease.
  if (!verifyWeb(plan, { ...report, result: report.webResult }, { allowFailedFull: true })) {
    throw new Error("Inconsistent web check for Android");
  }
}

export function complete(plan, report, digest, receipt) {
  validateInput(plan, report, digest);
  if (receipt.host !== "lisa" || receipt.sha !== plan.sha || receipt.runId !== report.runId ||
      receipt.distSha256 !== digest || !Number.isInteger(receipt.exitCode) ||
      !Number.isFinite(Date.parse(receipt.startedAt)) || !(Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt))) {
    throw new Error("Inconsistent Android receipt");
  }
  const nativePassed = receipt.exitCode === 0;
  if (plan.level === "full") {
    const { phase, junit } = receipt;
    if (!["npm", "android", "tests"].includes(phase) ||
        !["tests", "skipped", "errors", "failures"].every(key => Number.isInteger(junit?.[key]) && junit[key] >= 0) ||
        (phase === "tests" && (junit.tests <= junit.skipped || nativePassed !== (junit.errors + junit.failures === 0))) ||
        (phase !== "tests" && nativePassed)) {
      throw new Error("Inconsistent Android test evidence");
    }
  }
  const ok = nativePassed && report.webResult !== "failed";
  const result = ok ? report.webResult : "failed";
  const stage = { ...receipt, index: report.stages.length + 1, name: "android",
    command: "bash scripts/check-android.sh", status: nativePassed ? "passed" : "failed",
    durationMs: Date.parse(receipt.completedAt) - Date.parse(receipt.startedAt), logFile: "android.log" };
  return { ...report, ok, result, finalResult: result, failedStage: report.failedStage ?? (nativePassed ? null : "android"),
    stages: [...report.stages, stage], completedAt: new Date().toISOString(),
    durationMs: Date.now() - Date.parse(report.startedAt) };
}

if (import.meta.main) {
  const [, , dir, action] = process.argv;
  const plan = JSON.parse(process.env.SONDER_CI_PLAN);
  const report = JSON.parse(readFileSync(join(dir, "check-report.json"), "utf8"));
  const digest = createHash("sha256").update(readFileSync(join(dir, "dist.tar"))).digest("hex");
  if (action === "prepare") {
    validateInput(plan, report, digest);
    console.log(digest, report.runId);
  } else if (action === "finish") {
    const receipt = JSON.parse(readFileSync(join(dir, "android.json"), "utf8"));
    const aggregate = complete(plan, report, digest, receipt);
    writeReportFiles(dir, aggregate);
    if (!verify(plan, aggregate)) process.exitCode = 1;
  } else process.exitCode = 2;
}
