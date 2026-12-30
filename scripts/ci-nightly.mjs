#!/usr/bin/env node
// The nightly check (#905): the whole browser suite, every project, on origin/main, once a night. It never blocks a
// landing: its failures are filed as issues, one per failing test with no open issue, and fixed forward.
//
//   node scripts/ci-nightly.mjs          fetch origin/main, run `scripts/ci-run.sh --level full <sha>`, file issues
//
// Results go to artifacts/ci/nightly/: <date>-<sha7>.log (the run's output), latest.json (sha, result, failures,
// issues filed) and filed.json (every issue title the nightly has filed). A failure is filed when no open issue has
// its title, so one fixed and closed that breaks again is filed again. Installed as a
// systemd user timer on the coordinator host by scripts/install-nightly.sh.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { serviceDeadline } from "./lib/full-budget.mjs";
import { verifyPublishedGate } from "./lib/full-browser.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The failing tests of a check's report.json: its browser stage's failures that are not flaky or known. */
export function failingTests(report) {
  const failures = report?.browserFailures?.new ?? report?.knownFailures?.new ?? [];
  const tests = failures.map((failure) => ({ project: failure.project, file: failure.file, title: failure.title, line: failure.line ?? null, message: failure.message ?? "",
    ...(failure.rerunError ? { rerunError: failure.rerunError } : {}) }));
  // What failed the check besides its tests: an error outside any test, a limit, or a stage before the browser. A
  // check that failed with nothing to name (a stage stopped as too slow) is its stage.
  const other = (title, message = "") => tests.push({ project: null, file: null, title, line: null, message });
  if (tests.length && report.browserFailures?.error) other("Playwright reported an error outside any test", report.browserFailures.error);
  if (report?.limitEvents?.length) other("the full check reached its memory or task limit", report.limitEvents.join("\n"));
  if (report && !String(report.result ?? "").startsWith("passed") && ((!failures.length && report.failedStage !== "limits") || report.failedStage === "unit")) {
    const probes = Object.entries(report.workerChecks?.results ?? {}).filter(([, result]) => result !== "passed").map(([name]) => name);
    other(`the full check failed in stage ${report.failedStage ?? "unknown"}`,
      report.failedStage !== "unit" ? report.browserFailures?.error : probes.length ? `Worker probes that did not succeed: ${probes.join(", ")}` : "");
  }
  return tests;
}

/** One issue a failure: its title names the spec and the project. */
export function issueTitle(failure) {
  if (!failure.file) return `Nightly: ${failure.title}`;
  return `Nightly: ${failure.file} fails in ${failure.project}: ${failure.title}`;
}

export function issueBody(failure, sha) {
  const where = failure.file ? `${failure.file}${failure.line ? `:${failure.line}` : ""} in ${failure.project}` : "the check itself";
  const message = (failure.message || "").split("\n").slice(0, 12).join("\n");
  return [
    `The nightly full check of origin/main at ${sha} failed: ${where}.`,
    "",
    ...(message ? ["```", message, "```", ""] : []),
    ...(failure.rerunError ? [`Rerun alone: ${failure.rerunError.split("\n")[0]}`, ""] : []),
    "Filed by the nightly check (scripts/ci-nightly.mjs). Fix forward; the nightly never blocks a landing.",
  ].join("\n");
}

/**
 * Files an issue for each failure that has no open issue of its title: a failure fixed and closed that breaks again
 * is filed again. `gh` is the command to run (a fake one in the tests). When gh cannot list the open issues, the
 * ledger (every title the nightly filed) decides instead. The ledger is written after every issue created, so an
 * error part way through loses none. Returns the titles filed and those skipped.
 */
export function fileIssues({ failures, sha, ledgerPath, gh = "gh", cwd = ROOT, env = process.env }) {
  let ledger = [];
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
  } catch {
    // none filed yet
  }
  const save = () => {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  };
  const filed = [];
  const skipped = [];
  for (const failure of failures) {
    const title = issueTitle(failure);
    if (filed.includes(title) || skipped.includes(title)) continue;
    // GitHub's search takes the words; the exact title is then compared here. No quotes: search has no escapes.
    const words = title.replace(/["\\]/g, " ");
    const listed = spawnSync(gh, ["issue", "list", "--state", "open", "--search", `${words} in:title`, "--limit", "200", "--json", "title"], { cwd, env, encoding: "utf8" });
    let open = null;
    try {
      if (listed.status === 0) open = JSON.parse(listed.stdout || "[]");
    } catch {
      // an answer that is no list: the ledger decides
    }
    const known = Array.isArray(open) ? open.some((issue) => issue.title === title) : ledger.includes(title);
    if (known) {
      skipped.push(title);
      continue;
    }
    const created = spawnSync(gh, ["issue", "create", "--title", title, "--body", issueBody(failure, sha), "--label", "needs-triage"], { cwd, env, encoding: "utf8" });
    if (created.status !== 0) throw new Error(`gh issue create failed for "${title}": ${created.stderr || created.stdout}`);
    filed.push(title);
    if (!ledger.includes(title)) ledger.push(title);
    save();
  }
  return { filed, skipped };
}

/**
 * The newest report of a full check of `sha` written since `since` (ms) under artifacts/ci/<sha>/, or null: never a
 * land check's, and never one from before this night's run.
 */
export function latestReport(artifacts, sha, since = 0) {
  const dir = path.join(artifacts, sha);
  let newest = null;
  for (const run of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    for (const name of ["check-report.json", "report.json"]) {
      const file = path.join(dir, run, name);
      if (!fs.existsSync(file) || fs.statSync(file).mtimeMs < since) continue;
      let level = null;
      try {
        level = JSON.parse(fs.readFileSync(file, "utf8")).level ?? null;
      } catch {
        continue;
      }
      if (level !== "full") continue;
      if (!newest || fs.statSync(file).mtimeMs > fs.statSync(newest).mtimeMs) newest = file;
    }
  }
  return newest;
}

// Only summarize a terminal guard error. Earlier probes can recover, and
// the raw record contains local paths that do not belong in the summary.
function admissionError(output) {
  const log = output.trimEnd();
  let record;
  try {
    record = JSON.parse(log.slice(log.lastIndexOf("\n") + 1));
  } catch {
    return "";
  }
  if (record?.error !== "no eligible host fits after drain" || record.host !== null) return "";
  const seconds = record.infeasible_seconds;
  const elapsed = Number.isFinite(seconds) ? ` after ${seconds}s` : "";
  const shortages = [];
  for (const [host, fit] of Object.entries(record.fit ?? {})) {
    if (Number.isFinite(fit?.shortfall_cpu) && fit.shortfall_cpu > 0) {
      shortages.push(`${host} short by ${fit.shortfall_cpu} CPU`);
    }
  }
  return `. Admission failed${elapsed}: ${record.error}${shortages.length ? " (" + shortages.join(", ") + ")" : ""}`;
}

// Incomplete infrastructure may preserve a blocking test verdict. It does
// not authorize issue updates from a checkpoint or unverified failure list.
export function fleetDecision(reportFile, sha, status, output = "") {
  if (!reportFile) {
    const exit = status == null ? "" : ` (exit ${status})`;
    return {
      result: "incomplete", failures: [],
      issueError: `Issue updates suppressed: no full check report${exit}${admissionError(output)}`,
    };
  }
  try {
    const dir = path.dirname(reportFile);
    const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
    const result = fs.readFileSync(path.join(dir, "ci-ssh-result.txt"), "utf8").split("\n");
    if (report.sha !== sha || report.runId !== "run-" + path.basename(dir) ||
        ![0, 1].includes(status) || report.ok !== (status === 0) ||
        (status === 1 ? report.result !== "failed" : !String(report.result).startsWith("passed")) ||
        !result.includes("commit=" + sha) || !result.includes("exit_code=" + status) ||
        !result.includes("result=" + (status ? "remote_check_failed" : "passed")) ||
        !["report.json", "check-report.json"].every(name =>
          isDeepStrictEqual(report, JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))))) {
      throw new Error("unconfirmed fleet result");
    }
    verifyPublishedGate(dir, report);
    return { result: report.result, failures: status === 1 ? failingTests(report) : [] };
  } catch (error) {
    return { result: "incomplete", failures: [], issueError: "Issue updates suppressed: " + error.message };
  }
}

export function fetchMain(root, deadline) {
  // Limit the entire git process group, including SSH and credential helpers.
  function git(args) {
    const remaining = Math.floor((deadline - Number(process.hrtime.bigint() / 1000000n)) / 1000);
    const limit = Math.min(120, remaining - 240);
    if (limit < 1) throw new Error("Nightly deadline exhausted before fetch");
    return execFileSync("timeout", ["-k", "2", String(limit), "git", ...args],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  }
  git(["fetch", "--quiet", "origin", "main"]);
  return git(["rev-parse", "refs/remotes/origin/main"]).trim();
}

function main() {
  const deadline = serviceDeadline();
  process.env.SONDER_FULL_DEADLINE_MS = String(deadline);
  const artifacts = path.join(ROOT, "artifacts", "ci");
  const out = path.join(artifacts, "nightly");
  fs.mkdirSync(out, { recursive: true });
  const sha = fetchMain(ROOT, deadline);
  const date = new Date().toISOString().slice(0, 10);
  const log = path.join(out, `${date}-${sha.slice(0, 7)}.log`);
  const started = Date.now();
  // Merge before capture so an early stderr warning cannot follow the
  // terminal guard record that ci-run forwards on stdout through tee.
  const run = spawnSync("bash", [
    "-c", 'exec bash "$@" 2>&1', "nightly", path.join(ROOT, "scripts", "ci-run.sh"), "--level", "full", sha,
  ], { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const output = run.stdout ?? "";
  fs.writeFileSync(log, output);
  const reportFile = latestReport(artifacts, sha, started);
  let report = null;
  try {
    report = reportFile ? JSON.parse(fs.readFileSync(reportFile, "utf8")) : null;
  } catch {
    // no report to read
  }
  const fleet = hostname().split(".")[0] === "andi" || report?.browserBatchCount;
  const decision = fleet || !reportFile
    ? fleetDecision(reportFile, sha, run.status, output)
    : null;
  const failures = decision ? decision.failures : report ? failingTests(report) : [];
  let issues = { filed: [], skipped: [] };
  let issueError = decision?.issueError ?? null;
  try {
    if (failures.length) issues = fileIssues({ failures, sha, ledgerPath: path.join(out, "filed.json") });
  } catch (error) {
    issueError = error.message;
  }
  const latest = { date, sha, exit: run.status, result: decision?.result ?? report?.result ?? null, report: reportFile, log, failures: failures.map(issueTitle), ...issues, issueError };
  fs.writeFileSync(path.join(out, "latest.json"), `${JSON.stringify(latest, null, 2)}\n`);
  const detail = decision?.issueError ?? (issueError ? `filing failed: ${issueError}` : "");
  console.log(`nightly ${sha.slice(0, 7)}: ${latest.result ?? `exit ${run.status}`}, ${failures.length} failing, ${issues.filed.length} issue(s) filed${detail ? `; ${detail}` : ""}`);
  if (issueError) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
