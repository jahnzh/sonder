import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ownedTmpRoot = () => process.env.SONDER_TEST_TMPDIR || os.tmpdir();

function sonderTempNames(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith("sonder-"));
  } catch {
    return [];
  }
}

function runNested(files, tmp) {
  // Node marks test workers through this variable; it must not reach a new runner.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = spawnSync(process.execPath,
    ["--import", "tsx", "--test", "--test-isolation=process", "--test-reporter=tap", ...files], {
      cwd: repoRoot,
      env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
      encoding: "utf8",
      timeout: 180_000,
    });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const tests = Number(/^# tests (\d+)$/m.exec(result.stdout)?.[1] ?? 0);
  const passed = Number(/^# pass (\d+)$/m.exec(result.stdout)?.[1] ?? 0);
  const skipped = Number(/^# skipped (\d+)$/m.exec(result.stdout)?.[1] ?? -1);
  assert.ok(tests > 0, `nested runner executed no tests:\n${result.stdout.slice(-1000)}`);
  assert.equal(skipped, 0, `nested runner skipped tests:\n${result.stdout.slice(-1000)}`);
  assert.equal(passed, tests, `nested runner did not pass every test:\n${result.stdout.slice(-1000)}`);
  return passed;
}

function runTestsInTmp(relativeTestFiles) {
  // The child and every one of its fixtures remain in the caller's owned TMPDIR.
  const tmp = fs.mkdtempSync(path.join(ownedTmpRoot(), "sonder-tmp-leak-isolation-"));
  try {
    const before = new Set(sonderTempNames(tmp));
    const passed = runNested(relativeTestFiles.map((file) => path.join("tests", file)), tmp);
    const leaked = sonderTempNames(tmp).filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], `leaked sonder-* dirs: ${leaked.join(", ")}`);
    return passed;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a nested runner executes on a long private temp path without escaping it", () => {
  const root = fs.mkdtempSync(path.join(ownedTmpRoot(), "sonder-long-temp-"));
  try {
    const longRoot = path.join(root, "nested-".repeat(18));
    fs.mkdirSync(longRoot);
    const fixture = path.join(longRoot, "sample.test.mjs");
    fs.writeFileSync(fixture, 'import { test } from "node:test"; test("ran", () => {});\n');
    assert.ok(Buffer.byteLength(path.join(longRoot, "tsx-4294967295", "4294967295.pipe")) > 108);
    assert.equal(runNested([fixture], longRoot), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ci-ssh tests leave no sonder-* temp dirs in TMPDIR", (t) => {
  t.diagnostic(`${runTestsInTmp(["ci-ssh.test.ts"])} nested tests passed`);
});

test("ci-deck tests leave no sonder-* temp dirs in TMPDIR", (t) => {
  t.diagnostic(`${runTestsInTmp(["ci-deck.test.ts"])} nested tests passed`);
});

test("emulator-deck tests leave no sonder-* temp dirs in TMPDIR", (t) => {
  t.diagnostic(`${runTestsInTmp(["emulator-deck.test.ts"])} nested tests passed`);
});

test("test-android-emulator tests leave no sonder-* temp dirs in TMPDIR", (t) => {
  t.diagnostic(`${runTestsInTmp(["test-android-emulator.test.ts"])} nested tests passed`);
});
