import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { casesOf, reconcile } from "../scripts/lib/full-browser.mjs";
import { tempDir } from "./temp-dir.ts";

function batches() {
  const cwd = tempDir("sonder-batches-");
  const out = join(cwd, "report");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  mkdirSync(join(cwd, "tests/e2e"), { recursive: true });
  const seconds = {};
  for (let i = 1; i <= 6; ++i) {
    const file = "tests/e2e/" + i + ".spec.ts";
    seconds[file] = i;
    writeFileSync(join(cwd, file), "");
  }
  writeFileSync(join(cwd, "tests/e2e/spec-seconds.json"), JSON.stringify({ seconds }));
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "-qm", "specs");
  const sha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", sha);
  const stub = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, args.join(" ") + "\\n");
if (args[1] === "build") {
  fs.mkdirSync("dist");
  fs.writeFileSync("dist/index.html", "build");
}
if (args.includes("test:browser") && process.env.STOPPED) {
  for (const dir of ["test-results/one", "test-results-shard-2/two"]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + "/trace.zip", "trace");
  }
  process.kill(process.ppid, "SIGTERM");
  await new Promise(done => setTimeout(done, 20000));
}
if (args.includes("--list") || args.includes("test:browser")) {
  const listing = args.includes("--list");
  const filters = listing ? ["."] : JSON.parse(process.env.SONDER_FULL_PARTS).flat();
  const specs = Object.keys(${JSON.stringify(seconds)}).filter(f => filters.some(p => new RegExp(p).test(f)))
    .map(f => ({ file: f.slice(10), id: f, title: f, tests: [{ projectName: "chromium",
      status: "expected", expectedStatus: "passed", results: [{ retry: 0, status: "passed" }] }] }));
  const data = JSON.stringify({ suites: [{ specs }], errors: [],
    stats: { expected: specs.length, unexpected: 0, skipped: 0, flaky: 0, duration: 2 } });
  if (listing && !process.env.PLAYWRIGHT_JSON_OUTPUT_NAME) console.log(data); else fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, data);
}`;
  for (const file of ["npm", "npx"]) writeFileSync(join(cwd, file), stub, { mode: 0o755 });
  const leases = ["a".repeat(32), "b".repeat(32)];
  const calls = join(cwd, "calls");
  const read = file => JSON.parse(readFileSync(join(out, file), "utf8"));
  const run = (index, extra = {}) => spawnSync(process.execPath, [resolve("scripts/check-local.mjs"), "--ref", sha, "--output-dir", out],
    { cwd, encoding: "utf8", env: { ...process.env, PATH: cwd + ":" + process.env.PATH, CALLS: calls,
      SONDER_SPLIT_ANDROID: "1", SONDER_CHECK_LEVEL: "full", SONDER_BROWSER_SHARDS: "3",
      SONDER_WEB_RUN: "run-fixture", SONDER_WEB_BATCH: index + "/2", SONDER_WEB_LEASES: leases.slice(0, index).join(","), ...extra } });
  return { cwd, out, calls, leases, read, run };
}

test("a first batch that is stopped copies its traces into the report before its checkout is deleted", () => {
  const { cwd, out, run } = batches();
  const result = run(1, { STOPPED: "1" });
  assert.equal(result.status, 4, result.stdout + result.stderr);
  assert.ok(!existsSync(join(cwd, "sonder-local-check-full")));
  assert.equal(readFileSync(join(out, "test-results/one/trace.zip"), "utf8"), "trace");
  assert.equal(readFileSync(join(out, "test-results-shard-2/two/trace.zip"), "utf8"), "trace");
});

test("two real check-local processes use one install/build/unit and the same immutable input", () => {
  const { cwd, calls, leases, read, run } = batches();
  for (const index of [1, 2]) {
    const result = run(index);
    assert.equal(result.status, index === 1 ? 77 : 76, result.stdout + result.stderr);
    assert.equal(existsSync(join(cwd, "sonder-local-check-full")), index === 1);
  }
  const log = readFileSync(calls, "utf8").trim().split("\n");
  assert.deepEqual(log.map(s => s.split(" --")[0]), ["ci", "run build", "test", "playwright test", "run test:browser", "run test:browser"]);
  const report = read("report.json");
  assert.deepEqual(report, read("check-report.json"));
  assert.equal(report.browserComplete, true);
  const merged = read("playwright-results.json");
  const manifest = read("browser-manifest.json");
  assert.equal(casesOf(merged).length, 6);
  const check = () => reconcile(manifest, report.browserBatches, merged, leases);
  check();
  report.browserBatches[1].leaseId = leases[0];
  assert.throws(check);
  report.browserBatches[1].leaseId = leases[1];
  merged.suites.pop();
  assert.throws(check);
});

test("case inventory distinguishes projects, skips and retries and rejects missing results", () => {
  const item = { projectName: "chromium", expectedStatus: "passed", status: "flaky",
    results: [{ retry: 0, status: "failed" }, { retry: 1, status: "passed" }] };
  const tests = [item, { projectName: "firefox", status: "skipped", results: [{ retry: 0, status: "skipped" }] }];
  const suite = { specs: [{ id: "parameterized", file: "book.spec.ts", tests }],
    stats: { expected: 0, unexpected: 0, skipped: 1, flaky: 1 } };
  assert.deepEqual(casesOf(suite).map(c => c.attempts), [["failed", "passed"], ["skipped"]]);
  tests.push(item);
  assert.throws(() => casesOf(suite));
  tests.pop();
  item.results = [];
  assert.throws(() => casesOf(suite));
});

test("full retries isolate a single project and parameter, including same-line variants", async () => {
  const { retryCase, retryTime, validateRetry } = await import("../scripts/lib/full-browser.mjs");
  const { planReruns } = await import("../scripts/known-failures.mjs");
  const variant = (id, projectName = "firefox") => ({ id, file: "gallery.spec.ts", line: 147, title: id,
    tests: [{ projectName, timeout: 60000, expectedStatus: "passed", status: "expected", results: [{ retry: 0, status: "passed" }] }] });
  const specs = [variant("forest"), variant("light"), variant("forest", "chromium")];
  const inventory = { suites: [{ suites: [{ title: "compact", specs }] }] };
  const test = { title: "compact › forest", project: "firefox", file: "tests/e2e/gallery.spec.ts", line: 147 };
  const target = retryCase(inventory, test);
  assert.equal(target.selector, "[firefox] › gallery.spec.ts › compact › forest");
  const retry = (specs, result = { exitCode: 0 }, ms = 1000) => validateRetry(target, {
    specs, stats: { expected: specs.length, unexpected: 0, skipped: 0, flaky: 0 },
  }, result, ms);
  retry([specs[0]]);
  assert.throws(() => retry([specs[1]]));
  assert.throws(() => retry([specs[2]]));
  assert.throws(() => retry([]));
  assert.throws(() => retry(specs.slice(0, 2)));
  // The rerun has the limit of its own test, and a minute for the server, the browser and the clean-up.
  assert.equal(target.limitMs, 120000);
  retry([specs[0]], undefined, 110000);
  assert.throws(() => retry([specs[0]], undefined, 125001), /longer than its limit/);
  assert.throws(() => retry([specs[0]], { exitCode: 1, tooSlow: true, signal: "SIGTERM" }, 120000), /stopped after 120 s/);
  assert.throws(() => retry([specs[0]], { exitCode: 1, signal: "SIGKILL" }), /ended by SIGKILL/);
  assert.throws(() => validateRetry(target, { specs: [specs[0]], errors: [{ message: "Worker teardown timeout\nat x" }],
    stats: { expected: 1, unexpected: 0, skipped: 0, flaky: 0 } }, { exitCode: 1 }, 1000), /error outside the test: Worker teardown timeout$/);
  // Near the end of the lease it gets what is left less two minutes, or does not start.
  assert.equal(retryTime(target, Infinity, 0), 120000);
  assert.equal(retryTime(target, 240000, 0), 120000);
  assert.equal(retryTime(target, 200000, 0), 80000);
  assert.equal(retryTime(target, 150000, 0), 30000);
  assert.throws(() => retryTime(target, 149999, 0), /no time was left in the lease/);
  // A test that times out again has failed again.
  const timedOut = variant("forest");
  Object.assign(timedOut.tests[0], { status: "unexpected", results: [{ retry: 0, status: "timedOut" }] });
  validateRetry(target, { specs: [timedOut], stats: { expected: 0, unexpected: 1, skipped: 0, flaky: 0 } }, { exitCode: 1 }, 90000);
  // Only a test that never ran may turn out to skip itself. One that failed must not.
  const skips = variant("forest");
  Object.assign(skips.tests[0], { status: "skipped", expectedStatus: "skipped", results: [{ retry: 0, status: "skipped" }] });
  const skipped = { specs: [skips], stats: { expected: 0, unexpected: 0, skipped: 1, flaky: 0 } };
  assert.throws(() => validateRetry(target, skipped, { exitCode: 0 }, 1000), /disagree/);
  assert.equal(validateRetry({ ...target, neverRan: true }, skipped, { exitCode: 0 }, 1000), "skipped_alone");
  // An unnamed describe is in the title, but not in the path that --test-list compares.
  const unnamed = { suites: [{ suites: [{ title: "", specs: [variant("light")] }, { title: "compact", specs: [variant("forest")] }] }] };
  assert.equal(retryCase(unnamed, { ...test, title: " › light" }).selector, "[firefox] › gallery.spec.ts › light");
  // The same path outside the unnamed describe is the same selector.
  unnamed.suites.push({ specs: [{ ...variant("light"), id: "other" }] });
  assert.throws(() => retryCase(unnamed, { ...test, title: " › light" }), /ambiguous/);
  assert.throws(() => retryCase(inventory, { ...test, title: "missing" }));
  specs.push(variant("forest"));
  assert.throws(() => retryCase(inventory, test));
  const plan = n => planReruns({ result: "failed", newFailures: Array(n).fill(test) });
  assert.equal(plan(12).tests.length, 12);
  assert.equal(plan(13).tests.length, 0);
});
