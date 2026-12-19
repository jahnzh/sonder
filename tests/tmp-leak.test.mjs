import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-dir.ts";
import { shortTempDir } from "./short-temp-dir.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sonderTempNames(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith("sonder-"));
  } catch {
    return [];
  }
}

function runTestsInTmp(relativeTestFiles) {
  const tmp = shortTempDir(os.tmpdir());
  try {
    const before = new Set(sonderTempNames(tmp));
    const result = spawnSync(
      "npx",
      ["tsx", "--test", ...relativeTestFiles.map((file) => path.join("tests", file))],
      {
        cwd: repoRoot,
        env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
        encoding: "utf8",
        timeout: 180_000,
      },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const leaked = sonderTempNames(tmp).filter((name) => !before.has(name));
    assert.deepEqual(leaked, [], `leaked sonder-* dirs: ${leaked.join(", ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a long temp root still gives the nested tsx runner a private short path on that filesystem", () => {
  const root = tempDir("sonder-long-temp-");
  const longRoot = path.join(root, "nested-".repeat(18));
  fs.mkdirSync(longRoot);
  const tmp = shortTempDir(longRoot);
  try {
    assert.equal(fs.statSync(tmp).dev, fs.statSync(longRoot).dev);
    assert.equal(fs.statSync(tmp).mode & 0o777, 0o700);
    assert.ok(Buffer.byteLength(path.join(tmp, "tsx-4294967295", "4294967295.pipe")) <= 100);
    const result = spawnSync("npx", ["tsx", "--eval", "process.stdout.write('ready')"], {
      cwd: repoRoot,
      env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, "ready");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ci-ssh tests leave no sonder-* temp dirs in TMPDIR", () => {
  runTestsInTmp(["ci-ssh.test.ts"]);
});

test("ci-deck tests leave no sonder-* temp dirs in TMPDIR", () => {
  runTestsInTmp(["ci-deck.test.ts"]);
});

test("emulator-deck tests leave no sonder-* temp dirs in TMPDIR", () => {
  runTestsInTmp(["emulator-deck.test.ts"]);
});

test("test-android-emulator tests leave no sonder-* temp dirs in TMPDIR", () => {
  runTestsInTmp(["test-android-emulator.test.ts"]);
});
