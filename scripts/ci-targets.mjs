import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { findChangedFiles, targetPlan } from "./check-local-support.mjs";

export function verify(plan, report) {
  if (report?.ok !== true || !verifyWeb(plan, report)) return false;
  if (!plan.targets.includes("android")) return true;
  const stage = report.stages.find(stage => stage.name === "android");
  if (stage?.status !== "passed") return false;
  if (!report.stages.some(stage => stage.name === "android-input")) return true;
  return stage.host === "lisa" && stage.exitCode === 0 && stage.sha === plan.sha &&
    stage.runId === report.runId && !!report.distSha256 && stage.distSha256 === report.distSha256;
}

export function verifyWeb(plan, report, { allowFailedFull = false } = {}) {
  const failedFull = allowFailedFull && plan.level === "full" && report?.result === "failed";
  if (!report?.selection || !Array.isArray(report.stages)) return false;
  const stages = new Map(report.stages.map((stage) => [stage.name, stage.status]));
  const unitFailed = failedFull && report.failedStage === "unit" && stages.get("unit") === "failed";
  const browserFailed = failedFull && stages.get("browser") === "failed";
  if (failedFull && !unitFailed && !(report.failedStage === "browser" && browserFailed)) return false;
  const workers = plan.targets.filter((id) => ["cpu", "wsl", "modal", "contract"].includes(id));
  if (workers.length && (report.workerChecks?.required !== true ||
      !workers.every((target) => report.workerChecks.results?.[target] === "passed" ||
        (unitFailed && report.workerChecks.results?.[target] === "missing")))) return false;
  return report.sha === plan.sha && report.level === plan.level &&
    report.selection.baseSha === plan.baseSha && report.selection.browser === plan.browser &&
    JSON.stringify(report.selection.targets) === JSON.stringify(plan.targets) &&
    ["install", "build"].every((name) => stages.get(name) === "passed") &&
    (unitFailed || stages.get("unit") === "passed") &&
    (plan.browser === "skip" ? stages.get("browser") === "skipped" :
      browserFailed || stages.get("browser") === "passed" || (stages.get("browser") === "failed" && ["passed_with_flaky", "passed_with_known_failures"].includes(report.result)));
}

if (import.meta.main) {
  if (process.argv[2] === "--verify") {
    if (!verify(JSON.parse(process.env.SONDER_CI_PLAN), JSON.parse(readFileSync(process.argv[3], "utf8")))) process.exitCode = 1;
  } else {
    const sha = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", (process.argv[2] || "HEAD")+"^{commit}"], { encoding: "utf8" }).trim();
    const level = process.env.SONDER_CHECK_LEVEL || "land";
    const { reasons, ...plan } = targetPlan(findChangedFiles(process.cwd(), sha), level);
    console.log(JSON.stringify({ sha, level, ...plan, ...(process.argv[3] === "--compact" ? {} : { reasons }) }));
  }
}
