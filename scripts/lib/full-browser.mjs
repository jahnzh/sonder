import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { dealSpecFiles, mergePlaywrightReports } from "../test-browser.mjs";

import { applyReruns, classifyBrowserRun, planReruns, validateKnownFailures } from "../known-failures.mjs";
import { writeReportFiles } from "../check-local-support.mjs";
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
  requireEvidence(!report.errors?.length && cases.length && new Set(cases.map(c => c.project + ":" + c.id)).size === cases.length,
    "empty, duplicated or errored suite");
  if (!listing) for (const status of ["expected", "unexpected", "skipped", "flaky"])
    requireEvidence(report.stats[status] === cases.filter(c => c.status === status).length, "stats mismatch");
  return cases.sort((a, b) => a.id.localeCompare(b.id) || a.project.localeCompare(b.project));
}

export function reconcile(manifest, batches, merged, leases) {
  const { sha, runId, distSha256, count, cases } = manifest;
  requireEvidence(count >= leases.length && new Set(leases).size === leases.length && batches.length === leases.length, "lease count");
  for (const [i, batch] of batches.entries()) {
    requireEvidence(batch.index === i + 1 && batch.leaseId === leases[i] && batch.sha === sha &&
      batch.runId === runId && batch.distSha256 === distSha256, "batch identity");
    const expected = cases.filter(c => c.index === i + 1).map(({ index, ...c }) => c);
    requireEvidence(expected.length && isDeepStrictEqual(expected, batch.cases.map(({ status, attempts, ...c }) => c)) &&
      batch.exitCode === Number(batch.cases.some(c => c.status === "unexpected")), "batch coverage or exit");
  }
  const actual = casesOf(merged);
  const all = batches.flatMap(b => b.cases).sort((a, b) => a.id.localeCompare(b.id) || a.project.localeCompare(b.project));
  requireEvidence(isDeepStrictEqual(actual, all) && (batches.length < count || actual.length === cases.length), "merged coverage");
}

// --test-list matches title paths by prefix. Check every path including
// describe blocks against the complete inventory before starting a retry.
export function retryCase(report, test) {
  const paths = [];
  function visit(suite, trail) {
    for (const spec of suite.specs ?? []) for (const item of spec.tests) {
      if (item.projectName === test.project && "tests/e2e/" + spec.file === test.file)
        paths.push({ id: spec.id, file: spec.file, project: item.projectName, titles: [...trail, spec.title] });
    }
    for (const child of suite.suites ?? []) visit(child, [...trail, child.title]);
  }
  for (const suite of report.suites) visit(suite, []);
  const matches = paths.filter(p => p.titles.join(" › ") === test.title);
  requireEvidence(matches.length === 1, "missing or ambiguous retry");
  const target = matches[0];
  const tokens = ["[" + target.project + "]", target.file, ...target.titles];
  requireEvidence(tokens.every(t => t && t.trim() === t && !/[\r\n›]/.test(t)) &&
    paths.filter(p => target.titles.every((title, i) => title === p.titles[i])).length === 1,
    "ambiguous retry selector");
  return { id: target.id, project: target.project, file: target.file, selector: tokens.join(" › ") };
}

export function validateRetry(target, report, result, elapsedMs) {
  requireEvidence(target && report && !result.signal && !result.tooSlow && elapsedMs <= 70000,
    "missing or timed out retry");
  const actual = casesOf(report);
  const [entry] = actual;
  requireEvidence(actual.length === 1 && entry.project === target.project && entry.id === target.id &&
    entry.file === target.file && entry.attempts.length === 1 && ["expected", "unexpected"].includes(entry.status) &&
    entry.attempts[0] !== "timedOut" && result.exitCode === Number(entry.status === "unexpected"),
    "wrong retry identity or outcome");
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
    finish(result) {
      const report = read(batchFile);
      const cases = casesOf(report);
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

export function checkMetrics(log, host, binding) {
  const web = host === "ao";
  const line = log.trim().split("\n").findLast(s => s.startsWith("host="));
  const fields = Object.fromEntries((line ?? "").split(" ").map(pair => pair.split("=")));
  requireEvidence(log.split("\n").includes(binding) && (fields.host?.toLowerCase() === host || (web && fields.host === "Jahn-Ubuntu")) &&
    log.includes(web ? "cpu.max=500000 100000" : "cpu.max=100000 100000") &&
    fields.arch === (web ? "aarch64" : "x86_64") &&
    Number(fields["memory.max"]) === (web ? 6144 : 2048) * 1048576 &&
    fields["pids.max"] === "768" && Number(fields["memory.peak"]) > 0 && Number(fields["pids.peak"]) > 0 &&
    ["memory.swap.max", "memory.swap.peak", "memory.events.oom", "memory.events.oom_kill", "pids.events.max"]
      .every(key => fields[key] === "0"), "missing or unsafe " + host + " counters");
}

// Reconstruct the gate from the committed policy, original results and the
// actual retry files. Neither a report flag nor a retry summary is a verdict.
function originalGate(sha, merged) {
  const file = process.env.SONDER_CI_KNOWN_FAILURES || "tests/known-failures.wsl-host.json";
  const policy = validateKnownFailures(JSON.parse(execFileSync("git", ["show", sha + ":" + file], { encoding: "utf8" })));
  requireEvidence(policy.ok, "invalid known failures");
  const gate = classifyBrowserRun({ entries: policy.entries, report: merged, stageExitCode: Number(merged.stats.unexpected > 0) });
  requireEvidence(!gate.error && gate.newFailures.length + gate.knownFailures.length === merged.stats.unexpected,
    "unclassified unexpected cases");
  return gate;
}

export function replayGate(dir, report, merged, last, unitFailed, initial) {
  const planned = last && !unitFailed ? planReruns(initial).tests : [];
  const records = report.browserReruns?.tests ?? [];
  const files = fs.readdirSync(dir).filter(name => /^playwright-rerun-.*\.json$/.test(name));
  requireEvidence(Array.isArray(records) && records.length === planned.length && files.length === planned.length,
    "retry cardinality");
  const reruns = planned.map((test, i) => {
    const record = records[i];
    const target = retryCase(merged, test);
    const file = "playwright-rerun-" + (i + 1) + ".json";
    requireEvidence(record.reportFile === file && record.caseId === target.id && !record.incomplete &&
      record.project === test.project && record.file === test.file && record.title === test.title &&
      Number.isFinite(record.durationMs) && record.durationMs >= 0, "misattributed retry");
    const retry = read(join(dir, file));
    validateRetry(target, retry, record, record.durationMs);
    requireEvidence(retryCase(retry, test).id === target.id &&
      record.outcome === (record.exitCode === 0 ? "passed_alone" : "failed_again"), "retry outcome");
    return { test, report: retry };
  });
  const gate = reruns.length ? applyReruns(initial, reruns) : initial;
  const claimed = report.browserFailures;
  requireEvidence(claimed?.result === gate.result && !claimed.error &&
    isDeepStrictEqual(claimed.new, gate.newFailures) && isDeepStrictEqual(claimed.known, gate.knownFailures) &&
    isDeepStrictEqual(claimed.flaky, gate.flaky), "browser failure classification");
  const failedStage = unitFailed ? "unit" : gate.result === "failed" ? "browser" : null;
  requireEvidence(report.failedStage === failedStage && (!last || report.webResult === (unitFailed ? "failed" : gate.result)),
    "browser verdict");
  return gate;
}

function validateOriginal(dir, report, plan, leases, count, previous) {
  const { sha, runId, distSha256 } = report;
  requireEvidence(sha === plan.sha && report.browserBatchCount === count && report.browserBatches.length === leases.length &&
    report.workerChecks?.required && ["cpu", "wsl", "modal", "contract"].every(t => report.workerChecks.results?.[t] === "passed"),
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
  for (const [i, lease] of leases.entries()) {
    const original = read(join(dir, "playwright-batch-" + (i + 1) + ".json"));
    requireEvidence(isDeepStrictEqual(casesOf(original), report.browserBatches[i].cases), "batch JSON mismatch");
    const log = fs.readFileSync(join(dir, "web-lease-" + (i + 1) + ".log"), "utf8");
    checkMetrics(log, "ao", `batch=${i + 1}/${count} run=${runId} sha=${sha} lease=${lease}`);
  }
  const stages = report.stages;
  requireEvidence(isDeepStrictEqual(stages.map(s => s.name), ["install", "build", "android-input", "unit", "browser"]) &&
    stages.every(s => !s.signal && Number.isInteger(s.exitCode) && s.exitCode >= 0 && s.exitCode < 128 &&
      s.status === (s.exitCode === 0 ? "passed" : "failed")) &&
    stages[4].exitCode === Number(merged.stats.unexpected > 0), "inconsistent stage evidence");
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
  const android = report.stages.at(-1);
  const failedStage = pending.failedStage ?? (android.status === "failed" ? "android" : null);
  requireEvidence(android.name === "android" && ["passed", "failed"].includes(android.status) &&
    report.failedStage === failedStage && report.webResult === pending.webResult &&
    report.result === (failedStage ? "failed" : pending.webResult) && report.finalResult === report.result &&
    report.browserComplete && report.androidComplete && !report.webError && !report.nativeError &&
    pending.runId === report.runId && pending.sha === report.sha && pending.browserComplete &&
    isDeepStrictEqual(report.browserBatches, pending.browserBatches) &&
    isDeepStrictEqual(report.browserFailures, pending.browserFailures) &&
    isDeepStrictEqual(report.browserReruns, pending.browserReruns), "unverified nightly report");
  const merged = read(join(dir, "playwright-results.json"));
  const manifest = read(join(dir, "browser-manifest.json"));
  requireEvidence(digest(join(dir, "browser-manifest.json")) === pending.browserManifestSha256, "changed manifest");
  reconcile(manifest, pending.browserBatches, merged, pending.browserBatches.map(b => b.leaseId));
  replayGate(dir, pending, merged, true, pending.failedStage === "unit", originalGate(pending.sha, merged));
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
      checkMetrics(fs.readFileSync(join(dir, "android.log"), "utf8"), "lisa",
        `lease=${value} run=${report.runId} sha=${report.sha} dist=${report.distSha256}`);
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
    }
  }
}
