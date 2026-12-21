import assert from "node:assert/strict";
import { test } from "node:test";
import { targets, targetPlan, sanitizeEnvironment } from "../scripts/check-local-support.mjs";
import { loadConfig, tiers } from "../scripts/ci-dispatch.mjs";
import { verify } from "../scripts/ci-targets.mjs";
import { tempDir } from "./temp-dir.ts";

test("mixed edits and both sides of moves select the union, unknown inputs go broad", () => {
  const all = ["web", "android", "cpu", "wsl", "modal", "contract"];
  for (const file of ["server/alignment-book-worker.ts", "src/reading-types.ts", "scripts/ci-targets.mjs", "unknown"])
    assert.deepEqual(targets([file]), all);
  assert.deepEqual(targets([]), all);
  assert.deepEqual(targets(["worker/ctc_gpu.py", "worker/ctc_sewd.py"]), ["cpu", "wsl", "modal", "contract"]);
  assert.deepEqual(targets(["worker/book_job.py", "android/app/build.gradle"]), all);
  assert.deepEqual(targets(["public/web.png"]), ["web", "android"]);
  assert.deepEqual(targets(["server/catalogue.ts"]), ["web"]);
  assert.deepEqual(targets(["worker/modal_image.py"]), ["web", "modal", "contract"]);
  assert.deepEqual(sanitizeEnvironment({ MODAL_TOKEN_SECRET: "secret", SONDER_CI_PLAN: "override" }), { NODE_ENV: "test" });
});

test("nightly uses configured order and overrides, requiring an SDK and test Python", () => {
  const config = loadConfig("scripts/ci-hosts.json", {SONDER_CI_LISA_HOST: "nightly-ssh"});
  assert.equal(config.hosts.lisa.ssh, "nightly-ssh");
  const plan = targetPlan({files: ["docs/example.md"], base: "main"}, "full");
  assert.deepEqual(tiers(config, {SONDER_CI_HOSTS: "wsl,lisa", SONDER_CI_PLAN: JSON.stringify(plan)}),
    { primary: ["lisa"], fallback: [] });
  assert.equal(plan.browser, "full");
});

test("a missing stage or different base never satisfies an aggregate receipt", () => {
  const plan = { ...targetPlan({files: ["worker/sparse_recognizer.py"], base: "origin"}, "land"), sha: "candidate", level: "land" };
  const report = { ok: true, workerChecks: { required: true, results: { cpu: "passed", wsl: "passed", modal: "passed", contract: "passed" } }, selection: plan, sha: plan.sha, level: plan.level,
    stages: ["install","build","unit","browser"].map(name => ({ name, status: name === "browser" ? "skipped" : "passed" })) };
  assert.equal(verify(plan, report), true);
  for (const target of ["cpu", "wsl", "modal", "contract"]) {
    for (const status of [undefined, "skipped", "failed"]) {
      const altered = structuredClone(report);
      altered.workerChecks.results[target] = status;
      assert.equal(verify(plan, altered), false);
    }
  }
  assert.equal(verify(plan, { ...report, workerChecks: { required: true } }), false);
  assert.equal(verify({...plan, baseSha: "stale"}, report), false);
  report.stages.splice(2, 1);
  assert.equal(verify(plan, report), false);
});

test("discovery preserves deletions and moves and fails closed without a base or candidate", async () => {
  const { execFileSync } = await import("node:child_process");
  const { findChangedFiles } = await import("../scripts/check-local-support.mjs");
  const fs = await import("node:fs");
  const cwd = tempDir("sonder-target-diff-");
  const git = (...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {cwd});
  git("init", "-q");
  fs.mkdirSync(cwd+"/worker");
  fs.mkdirSync(cwd+"/android");
  fs.writeFileSync(cwd+"/worker/ctc_sewd.py", "removed");
  fs.writeFileSync(cwd+"/worker/ctc_gpu.py", "moved");
  git("add", ".");
  git("commit", "-qm", "before");
  assert.throws(() => findChangedFiles(cwd, "HEAD"));
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("mv", "worker/ctc_gpu.py", "android/moved");
  git("rm", "-q", "worker/ctc_sewd.py");
  git("commit", "-qm", "after");
  assert.throws(() => findChangedFiles(cwd, "missing-candidate"));
  assert.deepEqual(findChangedFiles(cwd, "HEAD").files, ["android/moved", "worker/ctc_gpu.py", "worker/ctc_sewd.py"]);
});
