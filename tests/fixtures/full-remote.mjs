// Offline stand-ins for npm, Playwright and the transfer boundary. The real
// dispatcher, check-local, classification, retry and nightly code run unchanged.
import fs from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fleetDecision } from "./scripts/ci-nightly.mjs";

const [action, arg] = process.argv.slice(2);
const { MODE: mode, SONDER_WEB_RUN: runId, SONDER_WEB_LEASES: leaseId, SONDER_CI_PLAN } = process.env;
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const count = Number(process.env.SONDER_WEB_COUNT);
const counters = `memory.swap.max=0 memory.peak=100 memory.swap.peak=0 pids.max=${action === "native" ? 768 : 1536} pids.peak=120 memory.events.oom=0 memory.events.oom_kill=0 memory.events.oom_group_kill=0 pids.events.max=0`
  .replace("group_kill=0", mode === "group-kill" ? "group_kill=1" : "group_kill=0")
  .replace("oom=0", mode === "unsafe-counters" ? "oom=1" : "oom=0");
if (action === "start") {
  const { sha } = JSON.parse(SONDER_CI_PLAN);
  const result = spawnSync(process.execPath, ["scripts/check-local.mjs", "--ref", sha,
    "--known-failures", "tests/known-failures.wsl-host.json", "--output-dir", "remote/report"], {
    env: { ...process.env, SONDER_WEB_BATCH: "1/" + count, SONDER_BROWSER_SHARDS: "3", SONDER_WORKER_TORCH: "1",
      SONDER_WORKER_PYTHON: "/fixture/python3" }, stdio: "inherit",
  });
  fs.writeFileSync("remote/exit", String(result.status));
} else if (action === "transfer" && arg.endsWith(".log")) {
  const { sha } = JSON.parse(SONDER_CI_PLAN);
  fs.writeFileSync(arg, `batch=1/${count} run=${runId} sha=${sha} lease=${leaseId}\ncpu.max=500000 100000\nhost=ao arch=aarch64 memory.max=6442450944 ${counters}\n`);
} else if (action === "transfer") {
  fs.cpSync("remote/report", arg, { recursive: true });
  const file = join(arg, "playwright-rerun-1.json");
  if (mode === "missing") fs.unlinkSync(file);
  if (mode === "extra") fs.copyFileSync(file, join(arg, "playwright-rerun-2.json"));
  if (mode === "wrong-id" || mode === "wrong-outcome") {
    const retry = read(file);
    const spec = retry.suites[0].specs[0];
    if (mode === "wrong-id") spec.id = "second";
    else {
      spec.tests[0].status = "unexpected";
      spec.tests[0].results[0].status = "failed";
      retry.stats.expected = 0;
      retry.stats.unexpected = 1;
    }
    write(file, retry);
  }
  if (mode === "wrong-gate") for (const name of ["report.json", "check-report.json"]) {
    const copy = read(join(arg, name));
    copy.browserFailures.flaky = [];
    write(join(arg, name), copy);
  }
} else if (action === "native") {
  const { sha, distSha256 } = read("remote/report/report.json");
  const failure = Number(mode === "release-unsafe");
  const time = new Date().toISOString();
  console.error(`lease=${"b".repeat(32)} run=${runId} sha=${sha} dist=${distSha256}\ncpu.max=100000 100000\nhost=lisa arch=x86_64 memory.max=2147483648 ${failure ? "" : counters}`);
  console.log(JSON.stringify({ sha, distSha256, runId, host: "lisa", startedAt: time, completedAt: time,
    phase: "tests", exitCode: failure, junit: { tests: 1, failures: failure, skipped: 0, errors: 0 } }));
} else if (action === "decision") {
  const file = join(arg, "report.json");
  console.log(JSON.stringify(fleetDecision(file, read(file).sha, Number(process.argv[4]))));
} else if (action === "run" && arg === "build") {
  if (mode === "build-failure") process.exit(1);
  fs.mkdirSync("dist");
  fs.writeFileSync("dist/index.html", "web");
} else if (action === "test") {
  if (["unit-no-browser", "unit-no-probe"].includes(mode)) process.exitCode = 1;
  for (const target of ["cpu", "wsl", "modal", "contract"]) {
    if (!["lost-probe", "unit-no-probe"].includes(mode) || target !== "cpu") fs.writeFileSync(join(process.env.SONDER_WORKER_RESULTS, target), "passed");
  }
} else if (action === "playwright" || arg === "test:browser") {
  if (mode === "unit-no-browser") process.exit(1);
  const list = process.argv.find(s => s.startsWith("--test-list="))?.slice(12);
  const retry = !!list;
  // The selector of a rerun. Playwright leaves an unnamed describe out of the title path it compares.
  const wanted = retry ? fs.readFileSync(list, "utf8").match(/^\[firefox\] › (\d)\.spec\.ts › (\w+)\n$/).slice(1) : [];
  if (retry && mode === "retry-stopped") {
    // As Playwright does, start the server in a group of its own. The next rerun finds its port taken while it lives.
    const pid = join(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, "../../server.pid");
    if (wanted[0] === "1") {
      fs.writeFileSync(pid, String(spawn("sleep", ["60"], { detached: true, stdio: "ignore" }).pid));
      await new Promise(() => setInterval(() => {}, 1000));
    }
    if (fs.existsSync("/proc/" + fs.readFileSync(pid, "utf8"))) process.exit(1);
  }
  if (retry && mode === "retry-killed") {
    process.kill(process.pid, "SIGTERM");
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (retry && mode === "retry-silent") process.exit(1);
  if (retry && mode === "traces-stuck") {
    fs.mkdirSync("test-results", { recursive: true });
    fs.writeFileSync(join(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, "../test-results"), "in the way");
  }
  const failed = !retry || ["failed-again", "retry-timeout"].includes(mode);
  const listed = action === "playwright" && count === 2 ? 6 : 3;
  // What each test ends with. In the modes with two failures the second fails, or never runs, as well.
  const end = i => {
    if (retry && mode === "not-run-skipped" && i === 1) return "skipped";
    if (retry) return mode === "not-run-again" && i === 1 ? "failed" : failed ? mode === "retry-timeout" ? "timedOut" : "failed" : "passed";
    if (i === 0 && mode !== "outside-error" && mode !== "not-run-exit-0") return mode === "retry-timeout" ? "timedOut" : "failed";
    return i !== 1 ? "passed" : mode === "retry-stopped" ? "failed" : mode.startsWith("not-run") ? "skipped" : "passed";
  };
  const specs = ["first", "second", "third", "fourth", "fifth", "sixth"].slice(0, listed).map((id, i) => {
    const status = end(i);
    return { id, title: id, file: (i + 1) + ".spec.ts", line: 123, tests: [{ projectName: "firefox", expectedStatus: retry && status === "skipped" ? "skipped" : "passed",
      status: { passed: "expected", skipped: "skipped" }[status] ?? "unexpected", results: [{ retry: 0, status }] }] };
  }).filter(spec => !retry || spec.id === wanted[1]);
  const total = status => specs.filter(spec => spec.tests[0].status === status).length;
  const errors = mode === "outside-error" || mode === "outside-error-short" ? [{ message: "Worker teardown timeout of 30000ms exceeded." }] : [];
  // Without one of its cases the batch is not complete, whatever the error.
  if (mode === "outside-error-short" && action !== "playwright") specs.pop();
  const data = { config: { configFile: "/app/playwright.config.ts", rootDir: "/app/tests/e2e" },
    suites: [mode === "unnamed-describe" ? { suites: [{ title: "", specs }] } : { specs }], errors, stats: { expected: total("expected"),
      unexpected: total("unexpected"), skipped: total("skipped"), flaky: 0, duration: 1 } };
  if (action === "playwright") console.log(JSON.stringify({ ...data, errors: [] }));
  else {
    write(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME, data);
    process.exitCode = Number(total("unexpected") > 0 || errors.length > 0);
  }
}
