import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { dealSpecFiles, mergePlaywrightReports } from "../test-browser.mjs";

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

if (import.meta.main) {
  const [, , dir, action, value] = process.argv;
  const { writeReportFiles } = await import("../check-local-support.mjs");
  const { verifyWeb } = await import("../ci-targets.mjs");
  const plan = JSON.parse(process.env.SONDER_CI_PLAN);
  const leases = process.env.SONDER_WEB_LEASES.split(",");
  const count = Number(process.env.SONDER_WEB_COUNT);
  const copies = [];
  for (const name of ["report.json", "check-report.json"]) {
    try { copies.push(read(join(dir, name))); }
    catch (err) { if (action !== "incomplete") throw err; }
  }
  // Keep a locally validated checkpoint outside the remote copy targets.
  // A later failed transfer can leave the two aliases at different steps.
  const checkpoint = join(dir, "verified-web.json");
  const earlier = fs.existsSync(checkpoint) ? read(checkpoint) : null;
  if (action === "incomplete" && earlier && (!copies.length ||
      !copies.every(copy => isDeepStrictEqual(copy, copies[0])) ||
      copies[0].browserBatches?.length < earlier.browserBatches.length ||
      (earlier.failedStage && !copies[0].failedStage && !copies[0].browserComplete))) {
    copies.splice(0, copies.length, earlier);
  }
  const report = copies[0];
  requireEvidence(report && copies.every(copy => isDeepStrictEqual(report, copy)) &&
    report.sha === plan.sha && report.runId === process.env.SONDER_WEB_RUN, "conflicting or stale reports");
  const { sha, runId, distSha256 } = report;
  if (action === "native") {
    checkMetrics(fs.readFileSync(join(dir, "android.log"), "utf8"), "lisa",
      `lease=${value} run=${runId} sha=${sha} dist=${distSha256}`);
  } else if (action === "incomplete") {
    const failed = report.stages?.some(s => s.name === report.failedStage && s.status === "failed" && !s.signal) &&
      (["build", "unit"].includes(report.failedStage) ||
        (report.failedStage === "browser" && report.browserFailures?.new?.length > 0));
    const result = failed ? "failed" : "incomplete";
    writeReportFiles(dir, { ...report, ok: false, result, finalResult: result, browserComplete: false,
      androidComplete: false, nativeError: "invalid_input", webError: value,
      stages: [...report.stages, { name: "android", status: "incomplete", index: report.stages.length + 1 }] });
    console.log(result);
  } else {
    const last = count === leases.length;
    if (earlier) {
      requireEvidence(earlier.distSha256 === distSha256 && earlier.browserManifestSha256 === report.browserManifestSha256 &&
        isDeepStrictEqual(earlier.browserBatches, report.browserBatches.slice(0, -1)) &&
        isDeepStrictEqual(earlier.workerChecks, report.workerChecks) &&
        isDeepStrictEqual(earlier.stages.slice(0, -1), report.stages.slice(0, -1)), "checkpoint changed");
    }
    requireEvidence(report.browserBatchCount === count && report.browserBatches.length === leases.length &&
      report.browserComplete === last && report.ok === false &&
      report.result === (last ? "awaiting_android" : "awaiting_browser") && value === (last ? "76" : "77") &&
      verifyWeb(plan, { ...report, result: report.webResult ?? (report.failedStage ? "failed" : report.browserFailures?.result) },
        { allowFailedFull: true }), "stage or plan mismatch");
    const file = join(dir, "browser-manifest.json");
    const manifest = read(file);
    requireEvidence(manifest.runId === runId && manifest.sha === sha && manifest.count === count &&
      manifest.distSha256 === distSha256 && digest(join(dir, "dist.tar")) === distSha256 &&
      digest(file) === report.browserManifestSha256, "manifest identity");
    reconcile(manifest, report.browserBatches, read(join(dir, "playwright-results.json")), leases);
    for (const [i, lease] of leases.entries()) {
      const original = read(join(dir, "playwright-batch-" + (i + 1) + ".json"));
      requireEvidence(isDeepStrictEqual(casesOf(original), report.browserBatches[i].cases), "batch JSON mismatch");
      const log = fs.readFileSync(join(dir, "web-lease-" + (i + 1) + ".log"), "utf8");
      checkMetrics(log, "ao", `batch=${i + 1}/${count} run=${runId} sha=${sha} lease=${lease}`);
    }
    if (!last) fs.writeFileSync(checkpoint, JSON.stringify(report));
  }
}
