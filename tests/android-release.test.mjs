import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { tempDir } from "./temp-dir.ts";

const root = resolve(import.meta.dirname, "..");
const signer = join(root, "scripts/android-sign-release.mjs");
const cert = "ab".repeat(32);

function executable(path, content) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function fixture() {
  const dir = tempDir("sonder-android-release-");
  const bin = join(dir, "bin");
  const tools = join(dir, "tools");
  mkdirSync(bin);
  mkdirSync(tools);
  executable(join(tools, "zipalign"), '#!/bin/sh\n[ "$1" = "-c" ] || cp "$5" "$6"\n');
  executable(join(bin, "java"), '#!/bin/sh\ncp "$4" "$5"\n');
  executable(join(tools, "apksigner"), `#!/usr/bin/env node
const apk = JSON.parse(require('fs').readFileSync(process.argv[4], 'utf8'));
if (!apk.cert) process.exit(1);
console.log('Signer #1 certificate SHA-256 digest: ' + apk.cert);
`);
  executable(join(tools, "aapt"), `#!/usr/bin/env node
const apk = JSON.parse(require('fs').readFileSync(process.argv[4], 'utf8'));
console.log("package: name='" + apk.name + "' versionCode='" + apk.version + "'");
`);
  const env = { ...process.env, JAVA_HOME: "", PATH: `${bin}:${process.env.PATH}` };
  const unsigned = join(dir, "unsigned.apk");
  const current = join(dir, "served.apk");
  const output = join(dir, "output", "signed.apk");
  const properties = join(dir, "keystore.properties");
  writeFileSync(properties, "test properties only");
  const apk = (path, data) => writeFileSync(path, JSON.stringify({ name: "no.pecori.sonder", cert, ...data }));
  apk(unsigned, { version: 21 });
  apk(current, { version: 20 });
  const run = (expected = "21", target = current) => spawnSync(process.execPath,
    [signer, unsigned, output, properties, tools, expected, ...(target ? [target] : [])], { env, encoding: "utf8" });
  return { dir, tools, bin, env, unsigned, current, output, properties, apk, run };
}

test("a newer same-signer APK atomically replaces the served package", () => {
  const f = fixture();
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.current, "utf8"), readFileSync(f.output, "utf8"));
  assert.equal(JSON.parse(readFileSync(f.current, "utf8")).version, 21);
  assert.ok(!readdirSync(f.dir).some((name) => name.startsWith(".android-publish-")));
});

for (const scenario of [
  { name: "a different signer", data: { version: 21, cert: "cd".repeat(32) }, message: /signer differs/ },
  { name: "an equal version", data: { version: 20 }, message: /must exceed/ },
  { name: "an older version", data: { version: 19 }, message: /must exceed/ },
  { name: "a different package", data: { version: 21, name: "other.package" }, message: /Unexpected package/ },
  { name: "an unverified APK", data: { version: 21, cert: "" }, message: /Command failed/ },
]) {
  test(`refuses ${scenario.name} without touching the current APK`, () => {
    const f = fixture();
    f.apk(f.unsigned, scenario.data);
    const before = readFileSync(f.current);
    const result = f.run(String(scenario.data.version));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, scenario.message);
    assert.deepEqual(readFileSync(f.current), before);
  });
}

test("a mismatched requested version and a missing current APK are refused", () => {
  const f = fixture();
  const before = readFileSync(f.current);
  assert.match(f.run("22").stderr, /does not match/);
  assert.deepEqual(readFileSync(f.current), before);
  assert.match(f.run("21", join(f.dir, "missing.apk")).stderr, /current APK is missing/);
});

test("a test build can be signed without publishing it", () => {
  const f = fixture();
  const before = readFileSync(f.current);
  const result = f.run("21", "");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(f.current), before);
  assert.equal(JSON.parse(readFileSync(f.output, "utf8")).version, 21);
});

test("the update command refuses a branch commit not yet in main before contacting the build host", () => {
  const f = fixture();
  const repo = join(f.dir, "repo");
  const remote = join(f.dir, "origin.git");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(join(root, "scripts/build-android-release.sh"), join(repo, "scripts/build-android-release.sh"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "sample"), "main");
  git("add", ".");
  git("commit", "-m", "main");
  execFileSync("git", ["clone", "--bare", repo, remote], { stdio: "pipe" });
  git("remote", "add", "origin", remote);
  writeFileSync(join(repo, "sample"), "branch change");
  git("commit", "-am", "branch");
  const result = spawnSync("bash", [join(repo, "scripts/build-android-release.sh"), "--install", "HEAD"], {
    cwd: repo, encoding: "utf8", env: { ...f.env, SONDER_ANDROID_SIGNING_DIR: f.dir,
      SONDER_ANDROID_BUILD_TOOLS: f.tools, SONDER_APK_TARGET: f.current, SONDER_ANDROID_HOST: "unused" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Only a commit already on origin\/main/);
  assert.equal(JSON.parse(readFileSync(f.current, "utf8")).version, 20);
});

test("the reusable build cache refreshes source, preserves Gradle outputs and reinstalls changed dependencies", () => {
  const dir = tempDir("sonder-android-build-cache-");
  const stage = join(dir, "stage");
  const source = join(stage, "source");
  const cache = join(dir, "cache");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const log = join(dir, "calls");
  mkdirSync(join(source, "android/app/src/main/java"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(source, "package.json"), "{}");
  writeFileSync(join(source, "package-lock.json"), "lock one");
  writeFileSync(join(source, "android/app/src/main/java/A.java"), "first edit");
  writeFileSync(join(source, "android/app/src/main/java/removed.java"), "remove me");
  writeFileSync(join(source, "android/app/src/main/java/unchanged.java"), "same contents");
  executable(join(source, "android/gradlew"), `#!/bin/sh
echo gradle >> "$SONDER_TEST_LOG"
mkdir -p app/build/outputs/apk/release
printf '%s' "$SONDER_VERSION_CODE" > app/build/outputs/apk/release/app-release-unsigned.apk
`);
  executable(join(bin, "npm"), `#!/bin/sh
case "$1" in
  --version) echo 10 ;;
  ci) echo install >> "$SONDER_TEST_LOG"; mkdir -p node_modules ;;
  run) echo web >> "$SONDER_TEST_LOG" ;;
  *) exit 1 ;;
esac
`);
  executable(join(bin, "npx"), '#!/bin/sh\necho capacitor >> "$SONDER_TEST_LOG"\n');
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, SONDER_TEST_LOG: log };
  const run = () => spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "99"],
    { env, encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(stage, "unsigned.apk"), "utf8"), "99");
  const marker = join(cache, "checkout/android/app/build/cache.marker");
  writeFileSync(marker, "preserved");
  const rootBuildMarker = join(cache, "checkout/android/build/cache.marker");
  mkdirSync(join(cache, "checkout/android/build"));
  writeFileSync(rootBuildMarker, "preserved");
  const unchanged = join(cache, "checkout/android/app/src/main/java/unchanged.java");
  const unchangedTime = statSync(unchanged).mtimeMs;
  utimesSync(join(source, "android/app/src/main/java/unchanged.java"), new Date(1234567890000), new Date(1234567890000));
  writeFileSync(join(source, "android/app/src/main/java/A.java"), "second edit");
  rmSync(join(source, "android/app/src/main/java/removed.java"));
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(join(cache, "checkout/android/app/src/main/java/A.java"), "utf8"), "second edit");
  assert.equal(existsSync(join(cache, "checkout/android/app/src/main/java/removed.java")), false);
  assert.equal(readFileSync(marker, "utf8"), "preserved");
  assert.equal(readFileSync(rootBuildMarker, "utf8"), "preserved");
  assert.equal(statSync(unchanged).mtimeMs, unchangedTime);
  assert.equal(readFileSync(log, "utf8").match(/^install$/gm)?.length, 1);
  writeFileSync(join(source, "package-lock.json"), "lock two");
  const third = run();
  assert.equal(third.status, 0, third.stderr);
  assert.equal(readFileSync(log, "utf8").match(/^install$/gm)?.length, 2);
});
