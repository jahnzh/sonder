// Only the coordinator may combine a pending web report and a native receipt.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeReportFiles } from "./check-local-support.mjs";
import { verify, verifyWeb } from "./ci-targets.mjs";

function validatePending(plan, report) {
  if (!plan.targets.includes("android") || report.ok !== false || report.result !== "awaiting_android" ||
      !["passed", "passed_with_flaky", "passed_with_known_failures", "failed"].includes(report.webResult) ||
      !/^run-[a-zA-Z0-9-]+$/.test(report.runId) || !/^[a-f0-9]{64}$/.test(report.distSha256) ||
      !report.stages.some(stage => stage.name === "android-input" && stage.status === "passed") ||
      report.stages.some(stage => stage.name === "android")) {
    throw new Error("Missing or mismatched Android build input");
  }
  if (report.webResult === "failed" ? plan.level !== "full" : report.failedStage != null) {
    throw new Error("Inconsistent web verdict");
  }
  // Check every original selection and worker probe before taking another lease.
  if (!verifyWeb(plan, { ...report, result: report.webResult }, { allowFailedFull: true })) {
    throw new Error("Inconsistent web check for Android");
  }
}

export function validateInput(plan, report, digest) {
  validatePending(plan, report);
  if (report.distSha256 !== digest) throw new Error("Android build digest mismatch");
}

// Coverage and verdict are independent. Lost native evidence cannot erase a
// verified web failure or turn a successful web check into a test failure.
function aggregate(report, stage, nativeError = null) {
  const failedStage = report.failedStage ?? (stage.status === "failed" ? "android" : null);
  const result = failedStage ? "failed" : nativeError ? "incomplete" : report.webResult;
  return { ...report, ok: !failedStage && !nativeError, result, finalResult: result, failedStage,
    androidComplete: !nativeError, nativeError,
    stages: [...report.stages, { ...stage, name: "android", index: report.stages.length + 1 }],
    completedAt: new Date().toISOString(), durationMs: Date.now() - Date.parse(report.startedAt) };
}

export function complete(plan, report, digest, receipt) {
  validateInput(plan, report, digest);
  if (receipt.host !== "lisa" || receipt.sha !== plan.sha || receipt.runId !== report.runId ||
      receipt.distSha256 !== digest || !Number.isInteger(receipt.exitCode) || receipt.exitCode < 0 || receipt.exitCode > 255 ||
      !Number.isFinite(Date.parse(receipt.startedAt)) || !(Date.parse(receipt.completedAt) >= Date.parse(receipt.startedAt))) {
    throw new Error("Inconsistent Android receipt");
  }
  const nativePassed = receipt.exitCode === 0;
  if (plan.level === "full" || receipt.phase !== undefined) {
    const { phase, junit } = receipt;
    if (!["npm", "android", "tests"].includes(phase) ||
        !["tests", "skipped", "errors", "failures"].every(key => Number.isInteger(junit?.[key]) && junit[key] >= 0) ||
        junit.tests < junit.skipped + junit.errors + junit.failures ||
        (phase === "tests" && (junit.tests <= junit.skipped || nativePassed !== (junit.errors + junit.failures === 0))) ||
        (phase !== "tests" && nativePassed)) {
      throw new Error("Inconsistent Android test evidence");
    }
  }
  const nativeError = receipt.phase && receipt.phase !== "tests" ? receipt.phase : null;
  return aggregate(report, { ...receipt, command: "bash scripts/check-android.sh",
    status: nativeError ? "incomplete" : nativePassed ? "passed" : "failed",
    durationMs: Date.parse(receipt.completedAt) - Date.parse(receipt.startedAt), logFile: "android.log" }, nativeError);
}

function finish(plan, report, dir, error) {
  validatePending(plan, report);
  if (!error) {
    try {
      const receipt = JSON.parse(readFileSync(join(dir, "android.json"), "utf8"));
      return complete(plan, report, distDigest(dir), receipt);
    } catch (err) {
      console.error("Invalid native evidence:", err.message);
      error = "invalid_receipt";
    }
  }
  return aggregate(report, { status: "incomplete" }, error);
}

function distDigest(dir) {
  return createHash("sha256").update(readFileSync(join(dir, "dist.tar"))).digest("hex");
}

if (import.meta.main) {
  const [, , dir, action, error] = process.argv;
  const plan = JSON.parse(process.env.SONDER_CI_PLAN);
  const report = JSON.parse(readFileSync(join(dir, "check-report.json"), "utf8"));
  if (action === "prepare") {
    const digest = distDigest(dir);
    validateInput(plan, report, digest);
    console.log(digest, report.runId);
  } else if (action === "finish") {
    const combined = finish(plan, report, dir, error);
    if (combined.ok && !verify(plan, combined)) throw new Error("Inconsistent aggregate");
    writeReportFiles(dir, combined);
    // Only an explicit verdict can judge a commit. Node errors have no verdict.
    console.log(combined.ok ? "passed" : combined.result);
  } else process.exitCode = 2;
}
