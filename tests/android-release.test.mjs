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
  for (const name of ["build-android-release.sh", "android-release-main.sh"]) {
    copyFileSync(join(root, "scripts", name), join(repo, "scripts", name));
  }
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

test("a cached signing file or incoming key is refused before source synchronization", () => {
  for (const [area, name] of [["checkout", "android/keystore.properties"], ["checkout", "keys/release.P12"], ["source", "keys/release.jks"]]) {
    const dir = tempDir("sonder-android-key-guard-");
    const stage = join(dir, "stage");
    const cache = join(dir, "cache");
    const work = join(cache, "checkout");
    const source = join(stage, "source");
    mkdirSync(source, { recursive: true });
    mkdirSync(work, { recursive: true });
    const key = join(area === "source" ? source : work, name);
    mkdirSync(resolve(key, ".."), { recursive: true });
    writeFileSync(key, "private test file");
    const untouched = join(work, "not-in-source");
    writeFileSync(untouched, "must survive refusal");
    const result = spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "1"], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected signing file/);
    assert.equal(readFileSync(key, "utf8"), "private test file");
    assert.equal(readFileSync(untouched, "utf8"), "must survive refusal");
  }
});

test("emulator detection recognizes both AVD launch forms and ignores unrelated commands", () => {
  const f = fixture();
  const sample = join(f.dir, "processes");
  writeFileSync(sample, [
    "/sdk/emulator -avd pixel -no-window",
    "/sdk/emulator @other -no-window",
    "/sdk/qemu-system-x86_64-headless -avd third",
    "/sdk/qemu-system-x86_64 @fourth",
    "python script.py -avd ignored",
  ].join("\n"));
  executable(join(f.bin, "ps"), '#!/bin/sh\ncat "$TEST_PROCESSES"\n');
  const result = spawnSync("bash", [join(root, "scripts/android-emulator-processes.sh")], {
    env: { ...f.env, TEST_PROCESSES: sample }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "4");
});

function hostFixture() {
  const f = fixture();
  const repo = join(f.dir, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  for (const name of ["build-android-release.sh", "android-release-main.sh", "android-emulator-processes.sh",
    "android-release-remote.sh", "android-sign-release.mjs", "AndroidReleaseSign.java"]) {
    copyFileSync(join(root, "scripts", name), join(repo, "scripts", name));
  }
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(repo, "sample"), "test");
  writeFileSync(join(repo, "package.json"), "{}");
  writeFileSync(join(repo, "package-lock.json"), "{}");
  mkdirSync(join(repo, "android"));
  executable(join(repo, "android/gradlew"), `#!/bin/sh
mkdir -p app/build/outputs/apk/release
printf '{"name":"no.pecori.sonder","version":%s,"cert":"${cert}"}' "$SONDER_VERSION_CODE" > app/build/outputs/apk/release/app-release-unsigned.apk
`);
  git("add", ".");
  git("commit", "-m", "test");
  const log = join(f.dir, "lease.log");
  executable(join(f.bin, "python3"), '#!/bin/sh\nprintf "%s\\n" "$2" >> "$TEST_LEASE_LOG"\n');
  const env = { ...f.env, SONDER_ANDROID_SIGNING_DIR: f.dir, SONDER_ANDROID_BUILD_TOOLS: f.tools,
    SONDER_ANDROID_HOST: "jahn@lisa", SONDER_ANDROID_REMOTE_BASE: join(f.dir, "remote"),
    SONDER_ANDROID_OUTPUT_DIR: join(f.dir, "outputs"), TEST_LEASE_LOG: log };
  return { ...f, repo, env, log };
}

test("the complete update command builds, transfers and replaces only its isolated target", () => {
  const f = hostFixture();
  const remote = join(f.dir, "origin.git");
  const remoteHome = join(f.dir, "remote-home");
  mkdirSync(remoteHome);
  execFileSync("git", ["clone", "--bare", f.repo, remote], { stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: f.repo });
  f.apk(f.current, { version: 0 });
  executable(join(f.bin, "ssh"), `#!/usr/bin/env bash
while [[ $# -gt 0 && $1 == -* ]]; do [[ $1 == -o ]] && shift 2 || shift; done
shift
if [[ $* == 'hostname -s' ]]; then echo lisa; exit 0; fi
exec bash -c "$*"
`);
  executable(join(f.bin, "ps"), '#!/bin/sh\nexit 0\n');
  executable(join(f.bin, "npm"), '#!/bin/sh\ncase "$1" in --version) echo 10;; ci) mkdir -p node_modules;; run) :;; esac\n');
  executable(join(f.bin, "npx"), '#!/bin/sh\nexit 0\n');
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh"), "--install"], {
    cwd: f.repo, env: { ...f.env, HOME: remoteHome, SONDER_APK_TARGET: f.current }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(f.current, "utf8")).version, 1);
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), ["acquire", "release"]);
  assert.match(result.stdout, /APK transfer: \d+ ms/);
});

test("a user-at-lisa host alias acquires the lease and refuses an active emulator", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), `#!/bin/sh
case "$*" in
  *'hostname -s'*) echo lisa ;;
  *'bash -s'*) cat >/dev/null; echo 1 ;;
  *) exit 99 ;;
esac
`);
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh")], { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /emulator is running/);
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), ["acquire", "release"]);
});

test("an ambiguous host identity fails closed before building", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), '#!/bin/sh\nprintf "lisa\\nunexpected banner\\n"\n');
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh")], { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /host identity/);
  assert.equal(existsSync(f.log), false);
});

test("an unconfirmed remote build keeps the lisa lease instead of releasing it", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), `#!/bin/sh
case "$*" in
  *'hostname -s'*) echo lisa ;;
  *'tar -xf'*) cat >/dev/null ;;
  *'timeout --signal=TERM'*'bash -s'*) cat >/dev/null; exit 255 ;;
  *'bash -s'*) cat >/dev/null; echo 0 ;;
  *'mktemp -d'*) echo "$SONDER_ANDROID_REMOTE_BASE/android-stage.abc123" ;;
  *'test -f'*) exit 1 ;;
  *) exit 99 ;;
esac
`);
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh")], { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /lease remains held until expiry/);
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), ["acquire"]);
});

test("an unconfirmed source transfer keeps the lease instead of releasing it", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), `#!/bin/sh
case "$*" in
  *'hostname -s'*) echo lisa ;;
  *'tar -xf'*) cat >/dev/null; exit 255 ;;
  *'bash -s'*) cat >/dev/null; echo 0 ;;
  *'mktemp -d'*) echo "$SONDER_ANDROID_REMOTE_BASE/android-stage.abc123" ;;
  *'test -f'*) exit 1 ;;
  *) exit 99 ;;
esac
`);
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh")], { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /lease remains held until expiry/);
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), ["acquire"]);
});

for (const stopFails of [false, true]) {
  test(`a timed-out build ${stopFails ? "retains an uncertainty marker when daemon cleanup fails" : "stops its isolated daemon before reporting completion"}`, () => {
    const dir = tempDir("sonder-android-timeout-");
    const stage = join(dir, "stage");
    const source = join(stage, "source");
    const cache = join(dir, "cache");
    const bin = join(dir, "bin");
    const home = join(dir, "home");
    const log = join(dir, "gradle.log");
    mkdirSync(join(source, "android"), { recursive: true });
    mkdirSync(bin);
    mkdirSync(home);
    writeFileSync(join(source, "package.json"), "{}");
    writeFileSync(join(source, "package-lock.json"), "lock");
    executable(join(source, "android/gradlew"), `#!/bin/sh
if [ "$1" = '--stop' ]; then
  echo stop >> "$TEST_GRADLE_LOG"
  [ "$TEST_STOP_FAIL" != 1 ]
  exit $?
fi
echo start >> "$TEST_GRADLE_LOG"
sleep 60
`);
    executable(join(bin, "npm"), '#!/bin/sh\ncase "$1" in --version) echo 10;; ci) mkdir -p node_modules;; run) :;; esac\n');
    executable(join(bin, "npx"), '#!/bin/sh\nexit 0\n');
    const result = spawnSync("timeout", ["--signal=TERM", "--kill-after=4s", "2s", "bash",
      join(root, "scripts/android-release-remote.sh"), stage, cache, "1"], {
      encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`,
        TEST_GRADLE_LOG: log, TEST_STOP_FAIL: stopFails ? "1" : "0" },
    });
    assert.equal(result.status, 124, result.stderr);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["start", "stop"]);
    assert.equal(existsSync(join(cache, "cleanup-pending")), stopFails);
    assert.equal(existsSync(join(stage, "finished")), !stopFails);
  });
}

test("the reusable build cache refreshes source, preserves Gradle outputs and reinstalls changed dependencies", (t) => {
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
printf '%s|%s\\n' "$GRADLE_USER_HOME" "$GRADLE_RO_DEP_CACHE" > "$SONDER_TEST_LOG.home"
if [ "$TEST_SPAWN_BACKGROUND" = 1 ]; then
  sleep 30 </dev/null >/dev/null 2>&1 &
  echo $! > "$SONDER_TEST_LOG.daemon"
fi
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
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, SONDER_TEST_LOG: log,
    GRADLE_RO_DEP_CACHE: "/untrusted/live-cache", TEST_SPAWN_BACKGROUND: "1" };
  const run = () => spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "99"],
    { env, encoding: "utf8" });
  const first = run();
  t.after(() => {
    if (existsSync(`${log}.daemon`)) {
      try { process.kill(Number(readFileSync(`${log}.daemon`, "utf8"))); } catch {}
    }
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(spawnSync("flock", ["-n", join(cache, ".lock"), "true"]).status, 0, "a retained daemon must not hold the build lock");
  env.TEST_SPAWN_BACKGROUND = "0";
  assert.equal(readFileSync(join(stage, "unsigned.apk"), "utf8"), "99");
  assert.equal(readFileSync(`${log}.home`, "utf8").trim(), `${cache}/gradle-home|`);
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
