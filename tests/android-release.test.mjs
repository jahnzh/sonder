import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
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

// Like systemd 259, a scope started without --expand-environment=no loses the ${...} of its command.
const expandScope = `expand=1
while [ "$1" != "--unit" ]; do [ "$1" != "--expand-environment=no" ] || expand=0; shift; done
if [ $expand = 1 ]; then case "$*" in *'\${'*) echo "systemd-run expanded the command" >&2; exit 1;; esac; fi
`;

function stubScopes(bin) {
  executable(join(bin, "systemctl"), '#!/bin/sh\ncase "$*" in *LoadState*) echo not-found;; *TasksCurrent*) echo 0;; esac\nexit 0\n');
  executable(join(bin, "systemd-run"), '#!/bin/sh\n' + expandScope + 'shift 2\n[ "$1" != "--description" ] || shift 2\nexec "$@"\n');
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
console.log("package: name='" + apk.name + "' versionCode='" + apk.version + "' versionName='1.0." + apk.version + "'");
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
  for (const [area, name] of [["checkout", "android/keystore.properties"], ["checkout", "keys/release.P12"], ["source", "keys/release.jks"], ["source", "keys/private.PEM"]]) {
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
    "android-release-remote.sh", "android-sign-release.mjs", "publish-android-update.mjs", "AndroidReleaseSign.java"]) {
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
  stubScopes(f.bin);
  executable(join(f.bin, "python3"), '#!/bin/sh\nif [ "$1" = "-c" ]; then PATH="$TEST_REAL_PATH" exec python3 "$@"; fi\nprintf "%s\\n" "$2" >> "$TEST_LEASE_LOG"\n');
  const env = { ...f.env, SONDER_ANDROID_SIGNING_DIR: f.dir, SONDER_ANDROID_BUILD_TOOLS: f.tools,
    SONDER_ANDROID_HOST: "jahn@lisa", SONDER_ANDROID_REMOTE_BASE: join(f.dir, "remote"),
    SONDER_ANDROID_OUTPUT_DIR: join(f.dir, "outputs"), TEST_LEASE_LOG: log, TEST_REAL_PATH: process.env.PATH,
    TEST_GUARD_ROOT: join(f.dir, "lisa-guard") };
  return { ...f, repo, env, log };
}

const localSshStub = `#!/usr/bin/env bash
while [[ $# -gt 0 && $1 == -* ]]; do [[ $1 == -o ]] && shift 2 || shift; done
shift
[[ -z \${TEST_SSH_LOG:-} ]] || echo "$*" >> "$TEST_SSH_LOG"
if [[ $* == 'hostname -s' ]]; then echo lisa; exit 0; fi
cmd=$*
if [[ $cmd == *android-release-active* ]]; then
  cmd=$(printf '%s' "$cmd" | sed "s|/home/jahn/sonder-ci-tmp|$TEST_GUARD_ROOT|g")
fi
exec bash -c "$cmd"
`;

test("release SSH fixture leaves unrelated paths under the lisa base intact", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), localSshStub);
  const path = "/home/jahn/sonder-ci-tmp/fixture/ordinary-file";
  const result = spawnSync(join(f.bin, "ssh"), ["jahn@lisa", `printf '%s' '${path}'`], { env: f.env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, path);
});

test("tracked signing files are refused before any build-host connection", () => {
  for (const name of ["nested/release.P12", "android/keystore.properties", "nested/private.PEM", "android/signing.properties"]) {
    const f = hostFixture();
    const path = join(f.repo, name);
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, "disposable test key");
    execFileSync("git", ["add", "-f", name], { cwd: f.repo });
    execFileSync("git", ["commit", "-m", "track disposable signing file"], { cwd: f.repo, stdio: "pipe" });
    const contacted = join(f.dir, "ssh-contacted");
    executable(join(f.bin, "ssh"), '#!/bin/sh\ntouch "$TEST_SSH_CONTACTED"\nexit 1\n');
    const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh")], {
      cwd: f.repo, env: { ...f.env, TEST_SSH_CONTACTED: contacted }, encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing tracked signing file/);
    assert.equal(existsSync(contacted), false);
    assert.equal(existsSync(f.log), false);
  }
});

test("the complete update command builds, transfers and replaces only its isolated target", () => {
  const f = hostFixture();
  const remote = join(f.dir, "origin.git");
  const remoteHome = join(f.dir, "remote-home");
  mkdirSync(remoteHome);
  writeFileSync(join(f.repo, "second-commit"), "next version");
  execFileSync("git", ["add", "second-commit"], { cwd: f.repo });
  execFileSync("git", ["commit", "-m", "next version"], { cwd: f.repo, stdio: "pipe" });
  execFileSync("git", ["clone", "--bare", f.repo, remote], { stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: f.repo });
  f.apk(f.current, { version: 1 });
  executable(join(f.bin, "ssh"), localSshStub);
  executable(join(f.bin, "ps"), '#!/bin/sh\nexit 0\n');
  executable(join(f.bin, "npm"), '#!/bin/sh\ncase "$1" in --version) echo 10;; ci) mkdir -p node_modules;; run) :;; esac\n');
  executable(join(f.bin, "npx"), '#!/bin/sh\nexit 0\n');
  // Simulate a 56 ms backward wall-clock step on each sample. The local
  // SSH stub shares this clock with the remote build fixture.
  executable(join(f.bin, "date"), `#!/bin/sh
set -eu
[ "$1" = +%s%3N ] || exec /usr/bin/date "$@"
clock="$HOME/wall-clock"
ms=1800000000000
if [ -f "$clock" ]; then read -r ms < "$clock"; fi
echo "$((ms - 56))" > "$clock"
echo "$ms"
`);
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh"), "--install"], {
    cwd: f.repo, env: { ...f.env, HOME: remoteHome, SONDER_APK_TARGET: f.current }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(f.current, "utf8")).version, 2);
  const manifest = JSON.parse(readFileSync(join(f.dir, "android-updates", "stable", "latest.json"), "utf8"));
  assert.equal(manifest.versionCode, 2);
  assert.deepEqual(readFileSync(join(f.dir, "android-updates", "stable", `${manifest.sha256}.apk`)), readFileSync(f.current));
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), ["acquire", "release"]);
  assert.equal(existsSync(join(f.env.TEST_GUARD_ROOT, "android-release-active")), false);
  assert.match(result.stdout, /APK transfer: \d+ ms/);
  for (const label of ["source transfer", "source sync", "npm ci", "web build", "Capacitor sync", "Gradle", "local signing and verification"]) {
    assert.match(result.stdout, new RegExp(label + ": \\d+ ms"));
  }
  assert.equal(existsSync(join(remoteHome, "wall-clock")), false, "elapsed times must not sample the wall clock");
  // A same-commit retry uses the original signed bytes and does not contact the build host again.
  executable(join(f.bin, "ssh"), '#!/bin/sh\nexit 87\n');
  const retry = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh"), "--install"], {
    cwd: f.repo, env: { ...f.env, HOME: remoteHome, SONDER_APK_TARGET: f.current }, encoding: "utf8",
  });
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, "android-updates", "stable", "latest.json"), "utf8")), manifest);
});

test("a user-at-lisa host alias acquires the lease and refuses an active emulator", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), `#!/bin/bash
case "$*" in
  *'hostname -s'*) echo lisa ;;
  *'android-release-active'*) cmd=$(printf '%s' "$*" | sed "s|/home/jahn/sonder-ci-tmp|$TEST_GUARD_ROOT|g"); exec bash -c "$cmd" ;;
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

test("an expired lease does not let another build bypass the persistent guard", () => {
  const f = hostFixture();
  const guard = join(f.env.TEST_GUARD_ROOT, "android-release-active");
  const calls = join(f.dir, "ssh.log");
  mkdirSync(guard, { recursive: true });
  writeFileSync(join(guard, "owner"), "the previous build");
  executable(join(f.bin, "ssh"), localSshStub);
  executable(join(f.bin, "ps"), '#!/bin/sh\nexit 0\n');
  const result = spawnSync("bash", [join(f.repo, "scripts/build-android-release.sh")], {
    cwd: f.repo, env: { ...f.env, TEST_SSH_LOG: calls }, encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot acquire the lisa build guard/);
  assert.equal(readFileSync(join(guard, "owner"), "utf8"), "the previous build");
  assert.deepEqual(readFileSync(f.log, "utf8").trim().split("\n"), ["acquire", "release"]);
  assert.doesNotMatch(readFileSync(calls, "utf8"), /mktemp -d|tar -xf/);
});

test("an unconfirmed remote build keeps the lisa lease instead of releasing it", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), `#!/bin/bash
while [[ $# -gt 0 && $1 == -* ]]; do [[ $1 == -o ]] && shift 2 || shift; done
shift
case "$*" in
  *'hostname -s'*) echo lisa ;;
  *'android-release-active'*) cmd=$(printf '%s' "$*" | sed "s|/home/jahn/sonder-ci-tmp|$TEST_GUARD_ROOT|g"); exec bash -c "$cmd" ;;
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
  assert.equal(existsSync(join(f.env.TEST_GUARD_ROOT, "android-release-active", "owner")), true);
});

test("an unconfirmed source transfer keeps the lease instead of releasing it", () => {
  const f = hostFixture();
  executable(join(f.bin, "ssh"), `#!/bin/bash
while [[ $# -gt 0 && $1 == -* ]]; do [[ $1 == -o ]] && shift 2 || shift; done
shift
case "$*" in
  *'hostname -s'*) echo lisa ;;
  *'android-release-active'*) cmd=$(printf '%s' "$*" | sed "s|/home/jahn/sonder-ci-tmp|$TEST_GUARD_ROOT|g"); exec bash -c "$cmd" ;;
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
  assert.equal(existsSync(join(f.env.TEST_GUARD_ROOT, "android-release-active", "owner")), true);
});

test("a timed-out build verifies its scope before reporting completion", () => {
  const dir = tempDir("sonder-android-timeout-");
  const stage = join(dir, "stage");
  const source = join(stage, "source");
  const cache = join(dir, "cache");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  mkdirSync(join(source, "android"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  stubScopes(bin);
  writeFileSync(join(source, "package.json"), "{}");
  writeFileSync(join(source, "package-lock.json"), "lock");
  executable(join(source, "android/gradlew"), '#!/bin/sh\nsleep 60\n');
  executable(join(bin, "npm"), '#!/bin/sh\ncase "$1" in --version) echo 10;; ci) mkdir -p node_modules;; run) :;; esac\n');
  executable(join(bin, "npx"), '#!/bin/sh\nexit 0\n');
  const result = spawnSync("timeout", ["--signal=TERM", "--kill-after=4s", "2s", "bash",
    join(root, "scripts/android-release-remote.sh"), stage, cache, "1"], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 124, result.stderr);
  assert.equal(existsSync(join(cache, "cleanup-pending")), false);
  assert.equal(existsSync(join(stage, "finished")), true);
});

for (const [phase, killFails] of [["npm", false], ["npm", true], ["gradle", false], ["gradle", true],
  ["gradle-success", false], ["gradle-success", true]]) test(`a stubborn ${phase} child is ${killFails ? "left protected if scope signalling fails" : "stopped without signalling an unrelated process"}`, (t) => {
  const dir = tempDir("sonder-android-detached-");
  const stage = join(dir, "stage");
  const source = join(stage, "source");
  const cache = join(dir, "cache");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const scopeState = join(dir, "scopes");
  mkdirSync(join(source, "android"), { recursive: true });
  for (const path of [bin, home, scopeState]) mkdirSync(path);
  writeFileSync(join(source, "package.json"), "{}");
  writeFileSync(join(source, "package-lock.json"), "lock");
  const detach = `setsid python3 -c 'import os,signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); open(os.environ["TEST_SCOPE_STATES"]+"/"+os.environ["TEST_ACTIVE_SCOPE"],"w").write(str(os.getpid())); time.sleep(30)' </dev/null >/dev/null 2>&1 &
while [ ! -s "$TEST_SCOPE_STATES/$TEST_ACTIVE_SCOPE" ]; do sleep 0.01; done`;
  executable(join(bin, "npm"), `#!/bin/sh
case "$1" in
  --version) echo 10 ;;
  ci) mkdir -p node_modules ;;
  run) if [ "$TEST_DETACH_PHASE" = npm ]; then ${detach}; exit 1; fi ;;
esac
`);
  executable(join(bin, "npx"), '#!/bin/sh\nexit 0\n');
  executable(join(bin, "systemd-run"), '#!/bin/sh\n' + expandScope + 'shift\nexport TEST_ACTIVE_SCOPE="$1"\nshift\n[ "$1" != "--description" ] || shift 2\nexec "$@"\n');
  executable(join(bin, "systemctl"), `#!/usr/bin/env bash
shift
if [[ $1 == kill ]]; then
  scope=\${@: -1}
  for arg in "$@"; do [[ $arg == --signal=* ]] && signal=\${arg#*=}; done
  echo "$signal $scope" >> "$TEST_SIGNALS"
  [[ $TEST_KILL_FAIL != 1 ]] || exit 1
  kill -s "$signal" "$(cat "$TEST_SCOPE_STATES/$scope")" 2>/dev/null || true
  exit 0
fi
scope=$2
[[ $scope != app.slice ]] || { echo loaded; exit 0; }
pidfile="$TEST_SCOPE_STATES/$scope"
pid=$(cat "$pidfile" 2>/dev/null)
state=$(ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ')
if [[ -n $state && $state != Z* ]]; then
  case "$3" in
    *LoadState*) echo loaded ;;
    *Description*) name=\${scope#sonder-android-build-}; echo "Sonder Android build \${name%.scope}" ;;
    *TasksCurrent*) echo 1 ;;
  esac
else
  case "$3" in *LoadState*) echo not-found;; *TasksCurrent*) echo 0;; esac
fi
`);
  executable(join(source, "android/gradlew"), `#!/bin/sh
${detach}
if [ "$TEST_DETACH_PHASE" = gradle-success ]; then
  mkdir -p app/build/outputs/apk/release
  echo unsigned > app/build/outputs/apk/release/app-release-unsigned.apk
  exit 0
fi
exit 1
`);
  const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  unrelated.unref();
  t.after(() => {
    for (const name of readdirSync(scopeState)) {
      try { process.kill(Number(readFileSync(join(scopeState, name), "utf8"))); } catch {}
    }
    try { process.kill(unrelated.pid); } catch {}
  });
  const result = spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "1"], {
    encoding: "utf8", timeout: 15_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`,
      TEST_SCOPE_STATES: scopeState, TEST_SIGNALS: join(dir, "signals"), TEST_KILL_FAIL: killFails ? "1" : "0",
      TEST_DETACH_PHASE: phase },
  });
  assert.equal(result.status, phase === "gradle-success" && !killFails ? 0 : 1, result.stderr);
  assert.equal(existsSync(join(cache, "cleanup-pending")), killFails);
  assert.equal(existsSync(join(stage, "finished")), !killFails);
  const [scope] = readdirSync(scopeState);
  assert.deepEqual(readFileSync(join(dir, "signals"), "utf8").trim().split("\n"), [`TERM ${scope}`, `KILL ${scope}`]);
  const child = Number(readFileSync(join(scopeState, scope), "utf8"));
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(child)], { encoding: "utf8" }).stdout.trim();
  assert.equal(Boolean(state && !state.startsWith("Z")), killFails);
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0), "cleanup must not kill an unrelated process");
});

test("the scoped build command reaches bash with its variables unexpanded", () => {
  const f = fixture();
  stubScopes(f.bin);
  const script = readFileSync(join(root, "scripts/android-release-remote.sh"), "utf8");
  const runScoped = script.match(/^run_scoped\(\) \{\n[\s\S]*?^\}/m)[0];
  const result = spawnSync("bash", ["-euo", "pipefail", "-c", `STAGE=$1\n${runScoped}
    workload() { up=12.34; echo "$(( 10#\${up/./} * 10 ))"; }
    run_scoped bash -c "$(declare -f workload); workload"`, "_", f.dir], { env: f.env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "12340\n");
});

test("an existing scope is never reused or signalled", (t) => {
  const dir = tempDir("sonder-android-scope-collision-");
  const stage = join(dir, "stage");
  const source = join(stage, "source");
  const cache = join(dir, "cache");
  const bin = join(dir, "bin");
  const home = join(dir, "home");
  const invoked = join(dir, "scope-invoked");
  mkdirSync(join(source, "android"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(source, "package.json"), "{}");
  writeFileSync(join(source, "package-lock.json"), "lock");
  executable(join(source, "android/gradlew"), '#!/bin/sh\nexit 0\n');
  executable(join(bin, "npm"), '#!/bin/sh\ncase "$1" in --version) echo 10;; ci) mkdir -p node_modules;; run) :;; esac\n');
  executable(join(bin, "npx"), '#!/bin/sh\nexit 0\n');
  executable(join(bin, "systemctl"), '#!/bin/sh\necho loaded\nexit 0\n');
  executable(join(bin, "systemd-run"), '#!/bin/sh\ntouch "$TEST_SCOPE_INVOKED"\nexit 0\n');
  const unrelated = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  unrelated.unref();
  t.after(() => { try { process.kill(unrelated.pid); } catch {} });
  const result = spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "1"], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`,
      TEST_SCOPE_INVOKED: invoked },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to reuse an existing Android Gradle scope/);
  assert.equal(existsSync(invoked), false);
  assert.equal(existsSync(join(cache, "cleanup-pending")), false);
  assert.equal(existsSync(join(stage, "finished")), true);
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
});

test("cleanup does not signal a scope whose ownership changed", () => {
  const dir = tempDir("sonder-android-scope-owner-");
  const stage = join(dir, "stage"), source = join(stage, "source"), cache = join(dir, "cache");
  const bin = join(dir, "bin"), home = join(dir, "home"), calls = join(dir, "systemctl-calls");
  mkdirSync(join(source, "android"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(home);
  writeFileSync(join(source, "package.json"), "{}");
  writeFileSync(join(source, "package-lock.json"), "lock");
  executable(join(source, "android/gradlew"), '#!/bin/sh\nexit 1\n');
  executable(join(bin, "npm"), '#!/bin/sh\ncase "$1" in --version) echo 10;; ci) mkdir -p node_modules;; run) :;; esac\n');
  executable(join(bin, "npx"), '#!/bin/sh\nexit 0\n');
  executable(join(bin, "systemd-run"), '#!/bin/sh\ntouch "$TEST_SCOPE_STARTED"\nexit 1\n');
  executable(join(bin, "systemctl"), `#!/bin/sh
echo "$*" >> "$TEST_SCOPE_CALLS"
case "$*" in
  *app.slice*) echo loaded ;;
  *LoadState*) if [ -e "$TEST_SCOPE_STARTED" ]; then echo loaded; else echo not-found; fi ;;
  *Description*) echo 'a different owner' ;;
  *TasksCurrent*) echo 1 ;;
esac
`);
  const result = spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "1"], {
    encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`,
      TEST_SCOPE_STARTED: join(dir, "started"), TEST_SCOPE_CALLS: calls },
  });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(cache, "cleanup-pending")), true);
  assert.equal(existsSync(join(stage, "finished")), false);
  assert.doesNotMatch(readFileSync(calls, "utf8"), /\bkill\b/);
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
  stubScopes(bin);
  writeFileSync(join(source, "package.json"), "{}");
  writeFileSync(join(source, "package-lock.json"), "lock one");
  writeFileSync(join(source, "android/app/src/main/java/A.java"), "first edit");
  writeFileSync(join(source, "android/app/src/main/java/removed.java"), "remove me");
  writeFileSync(join(source, "android/app/src/main/java/unchanged.java"), "same contents");
  executable(join(source, "android/gradlew"), `#!/bin/sh
echo gradle >> "$SONDER_TEST_LOG"
printf '%s|%s\\n' "$GRADLE_USER_HOME" "$GRADLE_RO_DEP_CACHE" > "$SONDER_TEST_LOG.home"
printf '%s\\n' "$*" > "$SONDER_TEST_LOG.args"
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
    GRADLE_RO_DEP_CACHE: "/untrusted/live-cache" };
  const run = () => spawnSync("bash", [join(root, "scripts/android-release-remote.sh"), stage, cache, "99"],
    { env, encoding: "utf8" });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(spawnSync("flock", ["-n", join(cache, ".lock"), "true"]).status, 0);
  assert.match(readFileSync(`${log}.args`, "utf8"), /--no-daemon/);
  assert.equal(readFileSync(join(stage, "unsigned.apk"), "utf8"), "99");
  assert.equal(readFileSync(`${log}.home`, "utf8").trim(), `${cache}/gradle-home-scoped-v2|`);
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
