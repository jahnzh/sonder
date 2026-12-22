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

export function verifyWeb(plan, report) {
  if (!report?.selection || !Array.isArray(report.stages)) return false;
  const workers = plan.targets.filter((id) => ["cpu", "wsl", "modal", "contract"].includes(id));
  if (workers.length && (report.workerChecks?.required !== true ||
      !workers.every((target) => report.workerChecks.results?.[target] === "passed"))) return false;
  const stages = new Map(report.stages.map((stage) => [stage.name, stage.status]));
  return report.sha === plan.sha && report.level === plan.level &&
    report.selection.baseSha === plan.baseSha && report.selection.browser === plan.browser &&
    JSON.stringify(report.selection.targets) === JSON.stringify(plan.targets) &&
    ["install", "build", "unit"]
      .every((name) => stages.get(name) === "passed") &&
    (plan.browser === "skip" ? stages.get("browser") === "skipped" :
      stages.get("browser") === "passed" || (stages.get("browser") === "failed" && ["passed_with_flaky", "passed_with_known_failures"].includes(report.result)));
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
