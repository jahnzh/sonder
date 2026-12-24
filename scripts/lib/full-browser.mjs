import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { dealSpecFiles, mergePlaywrightReports } from "../test-browser.mjs";

import { applyReruns, classifyBrowserRun, planReruns, showsFailure, validateKnownFailures } from "../known-failures.mjs";
import { writeReportFiles } from "../check-local-support.mjs";
import { checkMetrics, limitEvents } from "./full-metrics.mjs";
import { complete } from "../ci-native.mjs";
import { verifyWeb } from "../ci-targets.mjs";

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const requireEvidence = (condition, message) => {
  if (!condition) throw new Error("Incomplete full check: " + message);
};

// Playwright's spec.id includes the parameterized title and project. Keep
// projectName explicitly as well so consumers need no title-based matching.
export function casesOf(report, listing = false) {
  const cases = [];
  function visit(suite) {
    for (const spec of suite.specs ?? []) for (const test of spec.tests) {
      const { projectName: project, status, results } = test;
      requireEvidence(project && spec.id && spec.file, "missing case identity");
      const entry = { project, id: spec.id, file: spec.file };
      if (!listing) {
        requireEvidence(["expected", "unexpected", "skipped", "flaky"].includes(status) &&
          results.length && results.every((r, i) => r.retry === i &&
            ["passed", "failed", "timedOut", "skipped"].includes(r.status)), "missing or interrupted result");
        const last = results.at(-1).status;
        requireEvidence((status === "skipped") === (last === "skipped") &&
          (status !== "expected" || last === test.expectedStatus) &&
          (status !== "unexpected" || last !== test.expectedStatus) &&
          (status !== "flaky" || (results.length > 1 && last === test.expectedStatus)), "inconsistent result");
        Object.assign(entry, { status, attempts: results.map(r => r.status) });
      }
      cases.push(entry);
    }
    for (const child of suite.suites ?? []) visit(child);
  }
  visit(report);
  requireEvidence(cases.length && new Set(cases.map(c => c.project + ":" + c.id)).size === cases.length,
    "empty or duplicated suite");
  if (!listing) for (const status of ["expected", "unexpected", "skipped", "flaky"])
    requireEvidence(report.stats[status] === cases.filter(c => c.status === status).length, "stats mismatch");
  return cases.sort((a, b) => a.id.localeCompare(b.id) || a.project.localeCompare(b.project));
}

// Playwright exits 1 for a failed test and for an error outside any test, such
// as a worker that did not end. With every result there, such an error makes
// the run failed, not incomplete.
const expectedExit = report => Number(report.stats.unexpected > 0 || report.errors.length > 0 || showsFailure(report));

export function reconcile(manifest, batches, merged, leases) {
  const { sha, runId, distSha256, count, cases } = manifest;
  requireEvidence(count >= leases.length && new Set(leases).size === leases.length && batches.length === leases.length, "lease count");
  for (const [i, batch] of batches.entries()) {
    requireEvidence(batch.index === i + 1 && batch.leaseId === leases[i] && batch.sha === sha &&
      batch.runId === runId && batch.distSha256 === distSha256, "batch identity");
    const expected = cases.filter(c => c.index === i + 1).map(({ index, ...c }) => c);
    requireEvidence(expected.length && isDeepStrictEqual(expected, batch.cases.map(({ status, attempts, ...c }) => c)) &&
      (batch.exitCode === 1 || batch.exitCode === 0 && !batch.cases.some(c => c.status === "unexpected")), "batch coverage or exit");
  }
  const actual = casesOf(merged);
  const all = batches.flatMap(b => b.cases).sort((a, b) => a.id.localeCompare(b.id) || a.project.localeCompare(b.project));
  requireEvidence(isDeepStrictEqual(actual, all) && (batches.length < count || actual.length === cases.length), "merged coverage");
}

// A rerun gets its test's own limit plus this, for the web server (30 s at
// most), the browser, and the hooks and clean-up after a test that timed out.
const RETRY_OVERHEAD_MS = 60000;

// --test-list matches title paths by prefix. Check every path including
// describe blocks against the complete inventory before starting a retry.
// Playwright leaves an unnamed describe out of that path.
export function retryCase(report, test) {
  const paths = [];
  function visit(suite, trail) {
    for (const spec of suite.specs ?? []) for (const item of spec.tests) {
      if (item.projectName === test.project && "tests/e2e/" + spec.file === test.file)
        paths.push({ id: spec.id, file: spec.file, project: item.projectName, titles: [...trail, spec.title],
          timeout: item.timeout, neverRan: item.status === "skipped" && item.expectedStatus !== "skipped" });
    }
    for (const child of suite.suites ?? []) visit(child, [...trail, child.title]);
  }
  for (const suite of report.suites) visit(suite, []);
  const matches = paths.filter(p => p.titles.join(" › ") === test.title);
  requireEvidence(matches.length === 1, "missing or ambiguous retry");
  const target = matches[0];
  const named = target.titles.filter(Boolean);
  const tokens = ["[" + target.project + "]", target.file, ...named];
  requireEvidence(target.titles.at(-1) && tokens.every(t => t.trim() === t && !/[\r\n›]/.test(t)) &&
    paths.filter(p => {
      const titles = p.titles.filter(Boolean);
      return p.file === target.file && named.every((title, i) => title === titles[i]);
    }).length === 1, "ambiguous retry selector");
  // The report holds the limit the test ran with. 0 is no limit.
  const limitMs = (target.timeout > 0 ? Math.min(target.timeout, 180000) : 180000) + RETRY_OVERHEAD_MS;
  return { id: target.id, project: target.project, file: target.file, limitMs, neverRan: target.neverRan, selector: tokens.join(" › ") };
}

// The time for a rerun in ms: its own limit, or what is left of the lease less
// two minutes to write the report and set the traces aside.
export function retryTime(target, leaseEndMs, now = Date.now()) {
  const left = leaseEndMs - now - 120000;
  requireEvidence(left >= 30000, "no time was left in the lease for this rerun");
  return Math.min(target.limitMs, left);
}

// A test that skips itself in its body is only known to do so once it runs.
function skippedOnPurpose(suite) {
  return (suite.specs ?? []).some(spec => spec.tests.some(t => t.status === "skipped" && t.expectedStatus === "skipped")) ||
    (suite.suites ?? []).some(skippedOnPurpose);
}

export function validateRetry(target, report, result, elapsedMs) {
  requireEvidence(!result.tooSlow, "the rerun was stopped after " + Math.round(elapsedMs / 1000) + " s without a result");
  requireEvidence(!result.signal, "the rerun was ended by " + result.signal);
  // Stopping a process tree takes up to 3 s.
  requireEvidence(elapsedMs <= target.limitMs + 5000, "the rerun took longer than its limit");
  requireEvidence(report, "the rerun wrote no result");
  requireEvidence(!report.errors?.length, "the rerun had an error outside the test: " + String(report.errors?.[0]?.message).split("\n")[0]);
  const actual = casesOf(report);
  const [entry] = actual;
  requireEvidence(actual.length === 1 && entry.project === target.project && entry.id === target.id &&
    entry.file === target.file && entry.attempts.length === 1 &&
    (["expected", "unexpected"].includes(entry.status) || (target.neverRan && skippedOnPurpose(report))) &&
    result.exitCode === Number(entry.status === "unexpected"),
    "the rerun ran another test, or its result and its exit code disagree");
  return entry.status === "skipped" ? "skipped_alone" : entry.status === "expected" ? "passed_alone" : "failed_again";
}

export function openBatch(env, dir, sha) {
  const [index, count] = env.SONDER_WEB_BATCH.split("/").map(Number);
  const runId = env.SONDER_WEB_RUN;
  const leases = env.SONDER_WEB_LEASES.split(",");
  requireEvidence(/^run-[a-zA-Z0-9-]+$/.test(runId) && index === leases.length && index <= count &&
    leases.every(id => /^[a-f0-9]{32}$/.test(id)) && new Set(leases).size === index, "invalid continuation");
  const previous = index > 1 ? read(join(dir, "report.json")) : null;
  if (previous) {
    requireEvidence(previous.result === "awaiting_browser" && previous.sha === sha && previous.runId === runId &&
      previous.browserBatches.length === index - 1 && previous.browserBatchCount === count &&
      previous.browserBatches.every((b, i) => b.leaseId === leases[i]) &&
      isDeepStrictEqual(previous, read(join(dir, "check-report.json"))), "stale continuation");
    fs.writeFileSync(join(dir, "resume-" + index), runId, { flag: "wx" });
  }
  const manifestFile = join(dir, "browser-manifest.json");
  const mergedFile = join(dir, "playwright-results.json");
  const batchFile = join(dir, "playwright-batch-" + index + ".json");
  const batches = previous?.browserBatches ?? [];
  const identity = { sha, runId };
  return {
    index, count, previous, runId, batches, more: index < count,
    prepare(cwd, stageEnv) {
      const distSha256 = digest(join(dir, "dist.tar"));
      Object.assign(identity, { distSha256 });
      // Check both the original archive and the actual files served on resume.
      execFileSync("tar", ["df", join(dir, "dist.tar")], { cwd });
      const shards = Number(stageEnv.SONDER_BROWSER_SHARDS);
      const parts = dealSpecFiles(cwd, count * shards);
      requireEvidence(parts?.length === count * shards, "insufficient spec partitions");
      if (!previous) {
        const listEnv = { ...stageEnv };
        delete listEnv.PLAYWRIGHT_JSON_OUTPUT_NAME;
        const listing = JSON.parse(execFileSync("npx", ["playwright", "test", "--list", "--reporter=json"],
          { cwd, env: listEnv, maxBuffer: 64000000, timeout: 120000 }));
        requireEvidence(!listing.errors?.length, "errored listing");
        const cases = casesOf(listing, true).map(c => {
          const part = parts.findIndex(filters => filters.some(filter => new RegExp(filter).test("tests/e2e/" + c.file)));
          requireEvidence(part >= 0, "unassigned case");
          return { ...c, index: 1 + Math.floor(part / shards) };
        });
        fs.writeFileSync(manifestFile, JSON.stringify({ ...identity, count, cases }), { flag: "wx" });
      } else {
        requireEvidence(distSha256 === previous.distSha256 && digest(manifestFile) === previous.browserManifestSha256,
          "changed archive or manifest");
      }
      stageEnv.SONDER_FULL_PARTS = JSON.stringify(parts.slice((index - 1) * shards, index * shards));
      stageEnv.PLAYWRIGHT_JSON_OUTPUT_NAME = batchFile;
    },
    retry(test, number, args) {
      const target = retryCase(read(mergedFile), test);
      const file = join(dir, "retry-" + number + ".txt");
      fs.writeFileSync(file, target.selector + "\n", { flag: "wx" });
      args.splice(-1, 1, "--test-list=" + file);
      return target;
    },
    validateRetry,
    retryTime,
    finish(result) {
      const report = read(batchFile);
      const cases = casesOf(report);
      if (!result.signal) result.exitCode ||= expectedExit(report);
      const prior = previous?.stages.find(s => s.name === "browser");
      const earlier = prior ? read(mergedFile) : null;
      const merged = earlier ? mergePlaywrightReports([earlier, report]) : report;
      batches.push({ ...identity, index, leaseId: leases.at(-1), cases, exitCode: result.exitCode });
      requireEvidence(!result.signal && !result.tooSlow, "interrupted batch");
      reconcile(read(manifestFile), batches, merged, leases);
      if (prior) {
        result.startedAt = prior.startedAt;
        result.durationMs += prior.durationMs;
        result.exitCode ||= prior.exitCode;
        merged.stats.duration = earlier.stats.duration + report.stats.duration;
      }
      fs.writeFileSync(mergedFile, JSON.stringify(merged));
      return digest(manifestFile);
    },
  };
}

// Reconstruct the gate from the committed policy, original results and the
// actual retry files. Neither a report flag nor a retry summary is a verdict.
function originalGate(sha, merged) {
  const file = process.env.SONDER_CI_KNOWN_FAILURES || "tests/known-failures.wsl-host.json";
  const policy = validateKnownFailures(JSON.parse(execFileSync("git", ["show", sha + ":" + file], { encoding: "utf8" })));
  requireEvidence(policy.ok, "invalid known failures");
  const gate = classifyBrowserRun({ entries: policy.entries, report: merged, stageExitCode: expectedExit(merged) });
  // Tests that never ran are failures too (known-failures.mjs), so there can be more than the unexpected ones.
  requireEvidence((!gate.error || merged.errors.length) &&
    gate.newFailures.length + gate.knownFailures.length >= merged.stats.unexpected, "unclassified unexpected cases");
  return gate;
}

export function replayGate(dir, report, merged, last, unitFailed, initial) {
  const planned = last && !unitFailed ? planReruns(initial).tests : [];
  const records = report.browserReruns?.tests ?? [];
  const files = fs.readdirSync(dir).filter(name => /^playwright-rerun-.*\.json$/.test(name));
  requireEvidence(Array.isArray(records) && records.length === planned.length &&
    files.every(name => records.some(record => record.reportFile === name)), "retry cardinality");
  const reruns = planned.map((test, i) => {
    const record = records[i];
    const file = "playwright-rerun-" + (i + 1) + ".json";
    requireEvidence(record.reportFile === file &&
      record.project === test.project && record.file === test.file && record.title === test.title &&
      Number.isFinite(record.durationMs) && record.durationMs >= 0, "misattributed retry");
    // A rerun without an answer clears nothing: the failure of the full run
    // stands. So its record needs no proof, but it has to say why.
    if (record.incomplete) {
      requireEvidence(typeof record.reason === "string" && record.reason && record.outcome === "incomplete",
        "unexplained retry without an answer");
      return { test, report: null, reportError: record.reason };
    }
    const target = retryCase(merged, test);
    requireEvidence(record.caseId === target.id, "misattributed retry");
    const retry = read(join(dir, file));
    const outcome = validateRetry(target, retry, record, record.durationMs);
    requireEvidence(retryCase(retry, test).id === target.id && record.outcome === outcome, "retry outcome");
    return { test, report: retry };
  });
  const gate = reruns.length ? applyReruns(initial, reruns) : initial;
  const claimed = report.browserFailures;
  requireEvidence(claimed?.result === gate.result && (claimed.error ?? null) === gate.error &&
    isDeepStrictEqual(claimed.new, gate.newFailures) && isDeepStrictEqual(claimed.known, gate.knownFailures) &&
    isDeepStrictEqual(claimed.flaky, gate.flaky), "browser failure classification");
  const failedStage = unitFailed ? "unit" : gate.result === "failed" ? "browser" : null;
  requireEvidence(report.failedStage === failedStage && (!last || report.webResult === (unitFailed ? "failed" : gate.result)),
    "browser verdict");
  return gate;
}

// A probe that did not succeed belongs to a failed unit stage: check-local
// fails the stage for it even when the suite passed.
function probed(report) {
  const unitFailed = report.stages.some(s => s.name === "unit" && s.status === "failed");
  return report.workerChecks?.required === true && ["cpu", "wsl", "modal", "contract"].every(t =>
    report.workerChecks.results?.[t] === "passed" || (report.workerChecks.results?.[t] === "missing" && unitFailed));
}

function verifyEarlyFailure(dir, report, plan, leases, count) {
  const { runId, sha, selection, stages, failedStage } = report;
  const index = failedStage === "build" ? 1 : 3;
  requireEvidence(["build", "unit"].includes(failedStage) && report.level === "full" &&
    report.browserBatchCount === count && selection.baseSha === plan.baseSha &&
    selection.browser === plan.browser && isDeepStrictEqual(selection.targets, plan.targets) &&
    isDeepStrictEqual(stages.map(s => s.name), ["install", "build", "android-input", "unit", "browser"]) &&
    stages.slice(0, index).every(s => s.status === "passed" && s.exitCode === 0 && !s.signal),
    "unverified early stage");
  const stage = stages[index];
  const { name, exitCode, startedAt, completedAt } = stage;
  requireEvidence(stage.status === "failed" && !stage.signal && Number.isInteger(exitCode) &&
    exitCode > 0 && exitCode < 126 && Date.parse(completedAt) >= Date.parse(startedAt) &&
    isDeepStrictEqual(read(join(dir, "stage-failure.json")), { runId, sha, name, exitCode, startedAt, completedAt }) &&
    stage.logFile === "stage-" + (index + 1) + "-" + name + ".log" && fs.statSync(join(dir, stage.logFile)).isFile(),
    "missing early process evidence");
  if (index === 1) {
    requireEvidence(stages.slice(2).every(s => s.status === "skipped" && s.exitCode === null), "build stage order");
  } else {
    requireEvidence(probed(report), "missing probes");
  }
  checkMetrics(fs.readFileSync(join(dir, "web-lease-1.log"), "utf8"), "ao",
    `batch=1/${count} run=${runId} sha=${sha} lease=${leases[0]}`);
}

function validateOriginal(dir, report, plan, leases, count, previous) {
  const { sha, runId, distSha256 } = report;
  requireEvidence(sha === plan.sha && report.browserBatchCount === count && report.browserBatches.length === leases.length &&
    probed(report),
    "missing worker probes or batch identity");
  if (previous) {
    requireEvidence(previous.distSha256 === distSha256 && previous.browserManifestSha256 === report.browserManifestSha256 &&
      isDeepStrictEqual(previous.browserBatches, report.browserBatches.slice(0, -1)) &&
      isDeepStrictEqual(previous.workerChecks, report.workerChecks) &&
      isDeepStrictEqual(previous.stages.slice(0, -1), report.stages.slice(0, -1)), "checkpoint changed");
  }
  const file = join(dir, "browser-manifest.json");
  const manifest = read(file);
  requireEvidence(manifest.runId === runId && manifest.sha === sha && manifest.count === count &&
    manifest.distSha256 === distSha256 && digest(join(dir, "dist.tar")) === distSha256 &&
    digest(file) === report.browserManifestSha256, "manifest identity");
  const merged = read(join(dir, "playwright-results.json"));
  reconcile(manifest, report.browserBatches, merged, leases);
  let suiteOffset = 0;
  const errors = [];
  for (const [i, lease] of leases.entries()) {
    const original = read(join(dir, "playwright-batch-" + (i + 1) + ".json"));
    // mergePlaywrightReports concatenates suites in lease order. Compare the
    // source titles and diagnostics too, since those become issue content.
    requireEvidence(isDeepStrictEqual(casesOf(original), report.browserBatches[i].cases) &&
      report.browserBatches[i].exitCode === expectedExit(original) &&
      isDeepStrictEqual(original.suites, merged.suites.slice(suiteOffset, suiteOffset + original.suites.length)),
      "batch JSON mismatch");
    suiteOffset += original.suites.length;
    errors.push(...original.errors);
    const log = fs.readFileSync(join(dir, "web-lease-" + (i + 1) + ".log"), "utf8");
    checkMetrics(log, "ao", `batch=${i + 1}/${count} run=${runId} sha=${sha} lease=${lease}`);
  }
  requireEvidence(suiteOffset === merged.suites.length && isDeepStrictEqual(errors, merged.errors), "unattributed suites or errors");
  const stages = report.stages;
  requireEvidence(isDeepStrictEqual(stages.map(s => s.name), ["install", "build", "android-input", "unit", "browser"]) &&
    stages.every(s => !s.signal && Number.isInteger(s.exitCode) && s.exitCode >= 0 && s.exitCode < 128 &&
      s.status === (s.exitCode === 0 ? "passed" : "failed")) &&
    stages[4].exitCode === expectedExit(merged), "inconsistent stage evidence");
  const unitFailed = stages[3].status === "failed";
  const initial = originalGate(sha, merged);
  const failedStage = unitFailed ? "unit" : initial.result === "failed" ? "browser" : null;
  requireEvidence(verifyWeb(plan, { ...report, failedStage, result: unitFailed ? "failed" : initial.result },
    { allowFailedFull: true }), "stage or plan mismatch");
  return { initial, merged, unitFailed, failedStage };
}

// Called again immediately before the nightly considers issue actions.
export function verifyPublishedGate(dir, report) {
  const pending = read(join(dir, "verified-web.json"));
  const { plan, leases, nativeLease, count } = read(join(dir, "verified-leases.json"));
  requireEvidence(report.browserComplete && report.androidComplete && !report.webError && !report.nativeError &&
    pending.browserComplete && pending.result === "awaiting_android" && pending.runId === report.runId &&
    pending.sha === report.sha && count === leases.length && /^[a-f0-9]{32}$/.test(nativeLease) &&
    !leases.includes(nativeLease), "unverified nightly report");
  const { initial, merged, unitFailed } = validateOriginal(dir, pending, plan, leases, count);
  replayGate(dir, pending, merged, true, unitFailed, initial);
  verifyNativeMetrics(dir, pending, nativeLease);
  const replay = complete(plan, pending, pending.distSha256, read(join(dir, "android.json")), null, limitEvents(dir, count));
  // Aggregation timestamps depend on when this replay runs.
  requireEvidence(isDeepStrictEqual(report, { ...replay, completedAt: report.completedAt, durationMs: report.durationMs }),
    "changed native or web evidence");
}

function verifyNativeMetrics(dir, report, lease) {
  checkMetrics(fs.readFileSync(join(dir, "android.log"), "utf8"), "lisa",
    `lease=${lease} run=${report.runId} sha=${report.sha} dist=${report.distSha256}`);
}

if (import.meta.main) {
  const [, , dir, action, value] = process.argv;
  const plan = JSON.parse(process.env.SONDER_CI_PLAN);
  const leases = process.env.SONDER_WEB_LEASES.split(",");
  const count = Number(process.env.SONDER_WEB_COUNT);
  const copies = [];
  for (const name of ["report.json", "check-report.json"]) {
    try { copies.push(read(join(dir, name))); }
    catch (err) { if (action !== "incomplete") throw err; }
  }
  const checkpoint = join(dir, "verified-web.json");
  const earlier = fs.existsSync(checkpoint) ? read(checkpoint) : null;
  const report = copies[0];
  const consistent = report && copies.every(copy => isDeepStrictEqual(report, copy)) &&
    report.sha === plan.sha && report.runId === process.env.SONDER_WEB_RUN;
  const last = count === leases.length;
  if (action === "incomplete") {
    // Report flags can be synthesized by missing worker probes or a killed
    // service. Only independently validated results can block another run.
    let source = earlier;
    let failedStage = earlier?.failedStage ?? null;
    if (consistent && (!earlier || earlier.browserBatches.length < leases.length)) {
      if (!earlier && leases.length === 1 && ["build", "unit"].includes(report.failedStage)) {
        try {
          verifyEarlyFailure(dir, report, plan, leases, count);
          failedStage = report.failedStage;
          source = report;
        } catch (error) {
          console.error(error.message);
        }
      }
      try {
        const original = validateOriginal(dir, report, plan, leases, count, earlier);
        // Discard any unproven flaky classification until retry replay succeeds.
        const gate = original.initial;
        const browserFailures = { result: gate.result, error: gate.error ?? null, summary: gate.summary,
          new: gate.newFailures, known: gate.knownFailures, flaky: gate.flaky ?? [] };
        source = { ...report, browserFailures, webResult: original.unitFailed ? "failed" : gate.result };
        if (source.knownFailures) source.knownFailures = { ...source.knownFailures, ...browserFailures };
        failedStage = original.failedStage;
        replayGate(dir, report, original.merged, last, original.unitFailed, gate);
        source = report;
        failedStage = report.failedStage;
      } catch (error) {
        console.error(error.message);
      }
    }
    const result = failedStage ? "failed" : "incomplete";
    const base = source ?? { sha: plan.sha, level: "full", runId: process.env.SONDER_WEB_RUN, stages: [] };
    writeReportFiles(dir, { ...base, ok: false, result, finalResult: result, failedStage, browserComplete: false,
      androidComplete: false, nativeError: value === "host_connectivity_lost" ? value : "invalid_input", webError: value,
      stages: [...base.stages, { name: "android", status: "incomplete", index: base.stages.length + 1 }] });
    console.log(result);
  } else {
    requireEvidence(consistent, "conflicting or stale reports");
    if (action === "native") {
      requireEvidence(isDeepStrictEqual(earlier, report), "changed web handoff");
      verifyNativeMetrics(dir, report, value);
    } else {
      requireEvidence(report.browserComplete === last && report.ok === false &&
        report.result === (last ? "awaiting_android" : "awaiting_browser") && value === (last ? "76" : "77"),
        "unexpected batch exit");
    }
    const { initial, merged, unitFailed } = validateOriginal(dir, report, plan, leases, count, action === "web" ? earlier : null);
    replayGate(dir, report, merged, last, unitFailed, initial);
    if (action === "web") {
      fs.writeFileSync(checkpoint + ".tmp", JSON.stringify(report));
      fs.renameSync(checkpoint + ".tmp", checkpoint);
    } else if (action === "native") {
      fs.writeFileSync(join(dir, "verified-leases.json"), JSON.stringify({ plan, leases, count, nativeLease: value }));
    }
  }
}
