import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { tempDir } from "./temp-dir.ts";

const script = resolve(import.meta.dirname, "../scripts/publish-android-update.mjs");
function fixture() {
  const dir = tempDir("sonder-android-publication-");
  const tools = join(dir, "tools"), updates = join(dir, "updates");
  mkdirSync(tools);
  const tool = (name, body) => { const path = join(tools, name); writeFileSync(path, body); chmodSync(path, 0o755); };
  tool("apksigner", `#!/usr/bin/env node
const a=JSON.parse(require('fs').readFileSync(process.argv[4], 'utf8'));
if(a.corrupt) process.exit(1);
console.log('Signer #1 certificate SHA-256 digest: '+a.cert);
`);
  tool("aapt", `#!/usr/bin/env node
const a=JSON.parse(require('fs').readFileSync(process.argv[4], 'utf8'));
console.log("package: name='"+a.name+"' versionCode='"+a.version+"' versionName='"+a.versionName+"'");
`);
  const apk = (name, { version = 1, channel = "stable", cert = "ab".repeat(32), ...extra } = {}) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ name: channel === "beta" ? "no.pecori.sonder.beta" : "no.pecori.sonder",
      version, versionName: `1.0.${version}`, cert, ...extra }));
    return path;
  };
  const run = (channel, candidate, baseline) => spawnSync(process.execPath, [script, channel, candidate, baseline, updates, tools], { encoding: "utf8" });
  const read = (channel) => JSON.parse(readFileSync(join(updates, channel, "latest.json"), "utf8"));
  return { dir, updates, apk, run, read };
}

test("one signed package is published atomically and can be retried idempotently", () => {
  const f = fixture();
  const old = f.apk("old.apk", { version: 1 }), next = f.apk("next.apk", { version: 2 });
  let result = f.run("stable", next, old);
  assert.equal(result.status, 0, result.stderr);
  const m = f.read("stable"), bytes = readFileSync(next);
  assert.equal(m.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(m.size, bytes.length);
  assert.equal(m.versionCode, 2);
  assert.deepEqual(readFileSync(join(f.updates, "stable", `${m.sha256}.apk`)), bytes);
  result = f.run("stable", next, old);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.read("stable"), m);
});

test("wrong package, signer, downgrade, same-version replacement and corrupt APK do not replace a channel", () => {
  const f = fixture();
  const old = f.apk("old.apk", { version: 1 }), current = f.apk("current.apk", { version: 2 });
  assert.equal(f.run("stable", current, old).status, 0);
  const before = f.read("stable");
  for (const [name, props] of [
    ["cross-channel", { channel: "beta", version: 3 }], ["signer", { version: 3, cert: "cd".repeat(32) }],
    ["stale", { version: 1 }], ["same-version", { version: 2, extra: "different contents" }],
    ["corrupt", { version: 3, corrupt: true }],
  ]) {
    const result = f.run("stable", f.apk(`${name}.apk`, props), old);
    assert.notEqual(result.status, 0, name);
    assert.deepEqual(f.read("stable"), before, name);
  }
});

test("beta is separate and cannot be published with the stable certificate", () => {
  const f = fixture();
  const stable = f.apk("stable.apk", { version: 3 });
  assert.equal(f.run("stable", stable, stable).status, 0);
  const betaWrong = f.apk("wrong-beta.apk", { channel: "beta", version: 36 });
  assert.notEqual(f.run("beta", betaWrong, betaWrong).status, 0);
  assert.equal(existsSync(join(f.updates, "beta", "latest.json")), false);
  const beta = f.apk("beta.apk", { channel: "beta", version: 36, cert: "cd".repeat(32) });
  assert.equal(f.run("beta", beta, beta).status, 0);
  assert.equal(f.read("beta").packageName, "no.pecori.sonder.beta");
  assert.equal(f.read("stable").packageName, "no.pecori.sonder");
});

test("publication stops if the current APK is corrupt or the shared publication lock exists", () => {
  const f = fixture();
  const old = f.apk("old.apk", { version: 1 }), next = f.apk("next.apk", { version: 2 });
  assert.equal(f.run("stable", old, old).status, 0);
  const published = f.read("stable");
  writeFileSync(join(f.updates, "stable", `${published.sha256}.apk`), "corrupt");
  assert.notEqual(f.run("stable", next, old).status, 0);
  assert.deepEqual(f.read("stable"), published);
  writeFileSync(join(f.updates, ".publish.lock"), "busy");
  assert.notEqual(f.run("stable", next, old).status, 0);
  assert.deepEqual(f.read("stable"), published);
});

test("stable legacy and channel publication share a lock and the same APK, with an idempotent retry", () => {
  const f = fixture();
  const legacy = f.apk("legacy.apk", { version: 1 });
  const next = f.apk("next.apk", { version: 2 });
  const run = () => spawnSync(process.execPath, [script, "stable", next, legacy, f.updates,
    join(f.dir, "tools"), legacy], { encoding: "utf8" });
  mkdirSync(f.updates, { recursive: true });
  writeFileSync(join(f.updates, ".publish.lock"), "busy");
  assert.notEqual(run().status, 0);
  assert.notDeepEqual(readFileSync(legacy), readFileSync(next));
  assert.equal(existsSync(join(f.updates, "stable", "latest.json")), false);
  rmSync(join(f.updates, ".publish.lock"));
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(readFileSync(legacy), readFileSync(next));
  assert.equal(f.read("stable").sha256, createHash("sha256").update(readFileSync(legacy)).digest("hex"));
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(readFileSync(legacy), readFileSync(next));
});

test("a mirror failure rolls back the channel and can be retried with the same signed APK", () => {
  const f = fixture();
  const old = f.apk("old.apk", { version: 1 });
  const next = f.apk("next.apk", { version: 2 });
  assert.equal(f.run("stable", old, old).status, 0);
  const previous = f.read("stable");
  const legacy = join(f.dir, "legacy");
  mkdirSync(legacy); // Replacing this directory with a file makes the final rename fail.
  const run = () => spawnSync(process.execPath, [script, "stable", next, old, f.updates,
    join(f.dir, "tools"), legacy, "2"], { encoding: "utf8" });
  assert.notEqual(run().status, 0);
  assert.deepEqual(f.read("stable"), previous);
  assert.equal(existsSync(join(f.updates, ".publish.lock")), false);
  rmSync(legacy, { recursive: true });
  writeFileSync(legacy, readFileSync(old));
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(readFileSync(legacy), readFileSync(next));
  assert.equal(f.read("stable").sha256, createHash("sha256").update(readFileSync(next)).digest("hex"));
});

test("a failed first stable publication leaves the legacy bootstrap authoritative", () => {
  const f = fixture();
  const old = f.apk("old.apk", { version: 1 });
  const next = f.apk("next.apk", { version: 2 });
  const legacy = join(f.dir, "legacy");
  mkdirSync(legacy);
  const run = () => spawnSync(process.execPath, [script, "stable", next, old, f.updates,
    join(f.dir, "tools"), legacy, "2"], { encoding: "utf8" });
  assert.notEqual(run().status, 0);
  assert.equal(existsSync(join(f.updates, "stable", "latest.json")), false);
  rmSync(legacy, { recursive: true });
  writeFileSync(legacy, readFileSync(old));
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(readFileSync(legacy), readFileSync(next));
  assert.equal(f.read("stable").versionCode, 2);
});
