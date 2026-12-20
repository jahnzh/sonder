import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { registerTempDir } from "./register-temp-dir.ts";
import { tempDir } from "./temp-dir.ts";

const script = path.resolve("scripts/ci-ssh.sh");
const stopScript = path.resolve("scripts/ci-stop.sh");

// `ssh` runs the remote command in a local shell, so the "host" is a temp directory.
// STUB_SSH_MODE=down fails every call like an unreachable host; STUB_SSH_PROBE=fail
// fails only the status polls; STUB_LOOPBACK=hang makes the loopback probe time out.
const sshStub = `#!/usr/bin/env bash
while [[ $# -gt 0 && $1 == -* ]]; do if [[ $1 == -o ]]; then shift 2; else shift; fi; done
shift
echo "$*" >>"$STUB_SSH_LOG"
[[ \${STUB_SSH_MODE:-local} == down ]] && exit 255
if [[ $* == *" -- probe "* && \${STUB_SSH_PROBE:-} == fail ]]; then cat >/dev/null; exit 255; fi
if [[ $* == *" -- probe "* && \${STUB_SSH_PROBE:-} == block ]]; then
  trap 'exit 143' TERM
  exec sleep 300
fi
if [[ $* == *" -- loopback_probe "* && \${STUB_LOOPBACK:-} == hang ]]; then
  cat >/dev/null
  echo "loopback_probe rc=124 elapsed_ms=4000"
  exit 3
fi
exec bash -c "$*"
`;

const scpStub = `#!/usr/bin/env bash
[[ \${STUB_SCP_MODE:-} == hang ]] && exec sleep 30
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in -q|-r) shift ;; -o) shift 2 ;; *) args+=("$1"); shift ;; esac
done
strip() { if [[ $1 != /* && $1 == *:* ]]; then echo "\${1#*:}"; else echo "$1"; fi; }
cp -r "$(strip "\${args[0]}")" "$(strip "\${args[1]}")"
`;

const npmStub = `#!/usr/bin/env bash
echo "cwd=$PWD args=$* base=$(git rev-parse --verify refs/remotes/origin/main 2>/dev/null) shards=\${SONDER_BROWSER_SHARDS:-} python=\${SONDER_WORKER_PYTHON:-} torch=\${SONDER_WORKER_TORCH:-}" >>"$STUB_NPM_LOG"
# The real scripts/check-local.mjs, whose first stage (npm ci) is this stub's trivial exit: STUB_CI_EXIT.
if [[ $1 == ci ]]; then exit "\${STUB_CI_EXIT:-0}"; fi
if [[ $1 == run && $2 == check ]]; then
  if [[ -n \${STUB_TMP_REPORT:-} ]]; then
    printf '%s\\n' "$SONDER_CI_UNIT_TMPDIR" >"$STUB_TMP_REPORT"
    printf '%s\\n' "\${TMPDIR:-}" >"$STUB_TMP_REPORT.base"
    mkdir "$SONDER_CI_UNIT_TMPDIR/sonder-live-fixture"
    if [[ \${STUB_OWNED_CHILD:-} == 1 ]]; then
      (cd "$SONDER_CI_UNIT_TMPDIR/sonder-live-fixture" && exec setsid bash -c '
        echo $$ > "$1"
        while :; do
          if [[ -e ping ]]; then rm ping; printf pong > pong; fi
          sleep 0.05
        done
      ' sonder-beta-test-child "$STUB_TMP_REPORT.child" "$STUB_CHILD_TAG") </dev/null >/dev/null 2>&1 &
    fi
  fi
  case "\${STUB_NPM_MODE:-pass}" in
    real-check) exec node "$STUB_CHECK_LOCAL" "\${@:4}" ;;
    fail) exit "\${STUB_NPM_EXIT:-7}" ;;
    fail-after-stage)
      # A check that got as far as a stage, as check-local.mjs marks it, and failed there.
      out=""; prev=""; for arg in "$@"; do [[ $prev == --output-dir ]] && out=$arg; prev=$arg; done
      echo started >"$out/stage-started"; exit "\${STUB_NPM_EXIT:-7}" ;;
    die) kill -KILL "$PPID"; sleep 5 ;;
    vanish) rm -rf "$(dirname "$PWD")"; sleep 5 ;;
    vanish-on-request)
      until [[ -e "$STUB_TMP_REPORT.vanish" ]]; do sleep 0.05; done
      rm -rf "$(dirname "$PWD")"; sleep 60 ;;
    hang)
      if [[ \${STUB_OWNED_CHILD:-} == 1 ]]; then
        while :; do
          if [[ -e "$STUB_TMP_REPORT.check-ping" ]]; then
            rm "$STUB_TMP_REPORT.check-ping"; printf pong > "$STUB_TMP_REPORT.check-pong"
          fi
          sleep 0.05
        done
      else sleep 60; fi ;;
    leave-server)
      # A check that is killed with a web server of its own still running: the server is in a session of its own,
      # its working directory the check's checkout folder, whose name the check wrote into its report folder.
      out=""; prev=""; for arg in "$@"; do [[ $prev == --output-dir ]] && out=$arg; prev=$arg; done
      checkout=$(mktemp -d "\${TMPDIR:-/tmp}/sonder-local-check-XXXXXX")
      mkdir -p "$out"; echo "$checkout" >"$out/checkout-dir"
      (cd "$checkout" && setsid sleep 120 >/dev/null 2>&1 & echo "$! $checkout" >"$STUB_LEFT_SERVER")
      sleep 60 ;;
    hang-in-stage)
      printf '%s\\n' '=== [Stage 4/6] npm run test:browser ===' '  3 passed' '=== [Stage 5/6] npm "run" "test:browser" "--" "--workers=1" "--repeat-each=2" "a.spec.ts" (in 2 parts) ===' '[part 1/2] Running 40 tests using 1 worker' '[part 2/2] Running 30 tests using 1 worker' '[part 1/2]   ✓  1 [chromium] › a.spec.ts:1:1 › one (1.0s)' '[part 2/2]   ✓  1 [firefox] › b.spec.ts:1:1 › two (1.0s)' '[part 2/2]   -  2 [firefox] › b.spec.ts:2:1 › three'
      sleep 60 ;;
  esac
fi
exit 0
`;

const ghStub = `#!/usr/bin/env bash
echo "$*" >>"$STUB_GH_LOG"
`;

// \`playwright install --dry-run\` lists STUB_BROWSER_DIRS (default: one present
// WebKit directory with a package list, like the real cache layout).
const npxStub = `#!/usr/bin/env bash
if [[ $* == *"install --dry-run"* ]]; then
  for dir in \${STUB_BROWSER_DIRS:-$STUB_BROWSER_CACHE/webkit-1}; do echo "  Install location:    $dir"; done
fi
exit 0
`;

// Only the packages the fixture's install-dependencies.sh lists are ever reported;
// STUB_DPKG_MISSING (space separated) names the ones that are not installed.
const dpkgStub = `#!/usr/bin/env bash
echo "dpkg-query $*" >>"$STUB_DPKG_LOG"
for pkg in gstreamer1.0-plugins-ugly:amd64 gstreamer1.0-gl:amd64 shared-mime-info; do
  [[ " \${STUB_DPKG_MISSING:-} " == *" $pkg "* ]] || echo "$pkg installed"
done
`;

// A developer's own SONDER_CI_* settings must not change what the tests see.
function cleanEnv() {
  const env = { ...process.env };
  // Also the caller's shard count, which the runner would pass on as "set by the caller".
  for (const key of Object.keys(env)) if (key.startsWith("SONDER_CI_") || key === "REPORT_JSON" || key === "SONDER_BROWSER_SHARDS" || key === "SONDER_WORKER_PYTHON" || key === "SONDER_WORKER_TORCH") delete env[key];
  return env;
}

// `df -P` shaped like real GNU coreutils output; the use is $STUB_DF_USE (default 42).
const dfStub = `#!/usr/bin/env bash
printf 'Filesystem     1024-blocks      Used Available Capacity Mounted on\\n/dev/vda2       1073432576 450841681 622590895      %s%% /\\n' "\${STUB_DF_USE:-42}"
`;

function fixture(t?: TestContext) {
  const base = tempDir("sonder-ci-ssh-");
  if (t) registerTempDir(t, base);
  const repo = path.join(base, "repo");
  const bin = path.join(base, "bin");
  const remote = path.join(base, "remote");
  fs.mkdirSync(path.join(repo, "scripts", "lib"), { recursive: true });
  fs.mkdirSync(bin);
  fs.mkdirSync(remote);
  fs.copyFileSync(script, path.join(repo, "scripts", "ci-ssh.sh"));
  fs.copyFileSync(stopScript, path.join(repo, "scripts", "ci-stop.sh"));
  for (const lib of ["ci-history.sh", "ci-disk.sh"]) {
    fs.copyFileSync(path.resolve("scripts/lib", lib), path.join(repo, "scripts", "lib", lib));
  }
  // The disk guard (#791) reads this df stub, never the machine's own disk.
  fs.writeFileSync(path.join(base, "df-stub"), dfStub, { mode: 0o755 });
  if (fs.existsSync(path.resolve("scripts/ci-hosts.json"))) {
    fs.copyFileSync(
      path.resolve("scripts/ci-hosts.json"),
      path.join(repo, "scripts", "ci-hosts.json"),
    );
  }
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "fixture",
      scripts: {
        "ci:ssh": "exec bash scripts/ci-ssh.sh",
        "ci:stop": "bash scripts/ci-stop.sh",
      },
    }) + "\n",
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  git("add", ".");
  git("commit", "-qm", "first");
  const first = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", first);
  fs.writeFileSync(path.join(repo, "later.txt"), "later\n");
  git("add", ".");
  git("commit", "-qm", "second");
  for (const [name, body] of Object.entries({
    ssh: sshStub,
    scp: scpStub,
    npm: npmStub,
    gh: ghStub,
    npx: npxStub,
    "dpkg-query": dpkgStub,
  }))
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  const browserCache = path.join(base, "ms-playwright");
  const webkitDir = path.join(browserCache, "webkit-1");
  fs.mkdirSync(path.join(webkitDir, "minibrowser-wpe"), { recursive: true });
  fs.writeFileSync(
    path.join(webkitDir, "minibrowser-wpe", "install-dependencies.sh"),
    'REQUIREDPACKAGES="gstreamer1.0-plugins-ugly:amd64 gstreamer1.0-gl:amd64 shared-mime-info"\nexit 99\n',
  );
  const logs = {
    dpkg: path.join(base, "dpkg.log"),
    ssh: path.join(base, "ssh.log"),
    npm: path.join(base, "npm.log"),
    gh: path.join(base, "gh.log"),
  };
  for (const file of Object.values(logs)) fs.writeFileSync(file, "");
  const read = (file: string) => fs.readFileSync(file, "utf8");

  function run(commit: string, env: Record<string, string> = {}) {
    const result = spawnSync("bash", [path.join(repo, "scripts", "ci-ssh.sh"), commit], {
      cwd: repo,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...cleanEnv(),
        PATH: `${bin}:${process.env.PATH}`,
        ...(env.SONDER_CI_REMOTE_BASE === undefined && !env.SONDER_CI_HOST ? { SONDER_CI_REMOTE_BASE: remote } : {}),
        SONDER_CI_POLL_INTERVAL: "0.2",
        SONDER_CI_LOOPBACK_PORT: "1",
        STUB_SSH_LOG: logs.ssh,
        STUB_NPM_LOG: logs.npm,
        STUB_GH_LOG: logs.gh,
        STUB_DPKG_LOG: logs.dpkg,
        STUB_BROWSER_CACHE: browserCache,
        SONDER_CI_DF: path.join(base, "df-stub"),
        ...env,
      },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  }

  function result(commit: string) {
    const root = path.join(repo, "artifacts", "ci", commit);
    const dir = fs.readdirSync(root).find((name) => name.startsWith("sonder-ci-") && !name.endsWith(".bundle"));
    assert.ok(dir, "run directory with a result file");
    return Object.fromEntries(
      read(path.join(root, dir, "ci-ssh-result.txt"))
        .trim()
        .split("\n")
        .map((line) => line.split("=", 2) as [string, string]),
    );
  }

  const checkCalls = () =>
    read(logs.npm)
      .split("\n")
      .filter((line) => line.includes("args=run check"));
  const localCheckCalls = () => checkCalls().filter((line) => line.startsWith(`cwd=${fs.realpathSync(repo)} `));

  return { base, repo, browserCache, first, second: git("rev-parse", "HEAD"), run, result, read, logs, remote, checkCalls, localCheckCalls };
}

function ciStopHangEnv(f: ReturnType<typeof fixture>) {
  return {
    ...cleanEnv(),
    PATH: `${path.join(f.base, "bin")}:${process.env.PATH}`,
    SONDER_CI_REMOTE_BASE: f.remote,
    SONDER_CI_POLL_INTERVAL: "0.2",
    SONDER_CI_LOOPBACK_PORT: "1",
    STUB_SSH_LOG: f.logs.ssh,
    STUB_NPM_LOG: f.logs.npm,
    STUB_GH_LOG: f.logs.gh,
    STUB_DPKG_LOG: f.logs.dpkg,
    STUB_BROWSER_CACHE: f.browserCache,
    SONDER_CI_DF: path.join(f.base, "df-stub"),
    STUB_NPM_MODE: "hang",
    STUB_SSH_PROBE: "block",
    SONDER_CI_MAX_WAIT: "300",
    SONDER_CI_STOP_WAIT: "45",
  };
}

describe("scripts/ci-ssh.sh", { concurrency: false }, () => {

for (const failure of ["killed", "vanished"] as const) test(`a ${failure} check cleans its detached child without affecting a concurrent check`, async (t) => {
  const f = fixture(t);
  const tempRoot = path.join(f.base, "remote-tmp");
  fs.mkdirSync(tempRoot);
  const unrelated = path.join(tempRoot, "sonder-tmp-unrelated");
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, "keep"), "other run");
  const reports = [path.join(f.base, "tmp-a"), path.join(f.base, "tmp-b")];
  const env = { ...ciStopHangEnv(f), STUB_SSH_PROBE: "", SONDER_CI_TMPDIR: tempRoot };
  const tags = reports.map((report) => `${report}.owned-child`);
  const children = reports.map((report, index) => spawn("bash", [path.join(f.repo, "scripts", "ci-ssh.sh"), f.second], {
    cwd: f.repo, env: { ...env, STUB_TMP_REPORT: report, STUB_OWNED_CHILD: "1", STUB_CHILD_TAG: tags[index]!,
      STUB_NPM_MODE: index === 0 && failure === "vanished" ? "vanish-on-request" : "hang" }, stdio: "ignore",
  }));
  const tempPaths: string[] = [];
  const ownedChildren: number[] = [];
  const alive = (pid: number, tag: string) => {
    try {
      const state = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
      return state !== "Z" && fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(tag);
    } catch { return false; }
  };
  t.after(() => {
    const cleanupPaths = reports.map((report, index) => {
      try { return tempPaths[index] || fs.readFileSync(report, "utf8").trim(); } catch { return ""; }
    });
    const cleanupChildren = reports.map((report, index) => {
      try { return ownedChildren[index] || Number(fs.readFileSync(`${report}.child`, "utf8")); } catch { return 0; }
    });
    for (const [index, pid] of cleanupChildren.entries()) {
      try {
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, "");
        const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
        if (alive(pid, tags[index]!) && cwd === path.join(cleanupPaths[index]!, "sonder-live-fixture") && group === pid) process.kill(-pid, "SIGKILL");
      } catch { /* the owned child has already exited */ }
    }
    for (const tmp of cleanupPaths) {
      try {
        const pid = Number(fs.readFileSync(path.join(tmp, "check.pid"), "utf8"));
        const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
        const owner = fs.readFileSync(path.join(tmp, ".owner"), "utf8").trim();
        const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (pid > 1 && group === pid && command.includes(owner)) process.kill(-pid, "SIGKILL");
      } catch { /* the owned check has already exited */ }
    }
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (reports.every((report) => fs.existsSync(report))) {
      const paths = reports.map((report) => fs.readFileSync(report, "utf8").trim());
      if (paths.every((tmp) => fs.existsSync(path.join(tmp, "check.pid")) && fs.existsSync(path.join(tmp, "sonder-live-fixture"))) &&
          reports.every((report) => fs.existsSync(`${report}.child`))) {
        tempPaths.push(...paths);
        ownedChildren.push(...reports.map((report) => Number(fs.readFileSync(`${report}.child`, "utf8"))));
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(tempPaths.length, 2, "both checks entered their own temp directories");
  assert.notEqual(tempPaths[0], tempPaths[1]);
  for (const report of reports) assert.equal(fs.readFileSync(`${report}.base`, "utf8").trim(), tempRoot, "host-wide TMPDIR remains shared");
  for (const tmp of tempPaths) {
    assert.equal(path.dirname(tmp), tempRoot);
    assert.equal(fs.statSync(tmp).mode & 0o777, 0o700);
    assert.ok(fs.existsSync(path.join(tmp, "sonder-live-fixture")));
  }
  for (const [index, pid] of ownedChildren.entries()) assert.ok(alive(pid, tags[index]!), "the detached child is running");
  const assertResponsive = async (index: number) => {
    const fixture = path.join(tempPaths[index]!, "sonder-live-fixture");
    const pong = path.join(fixture, "pong");
    fs.rmSync(pong, { force: true });
    fs.writeFileSync(path.join(fixture, "ping"), "ping");
    const until = Date.now() + 5_000;
    while (!fs.existsSync(pong) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fs.readFileSync(pong, "utf8"), "pong", "the surviving detached child remains functional");
  };
  const assertCheckResponsive = async (index: number) => {
    const pong = `${reports[index]}.check-pong`;
    fs.rmSync(pong, { force: true });
    fs.writeFileSync(`${reports[index]}.check-ping`, "ping");
    const until = Date.now() + 5_000;
    while (!fs.existsSync(pong) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fs.readFileSync(pong, "utf8"), "pong", "the surviving check remains functional");
    assert.equal(children[index]!.exitCode, null, "the surviving runner remains alive");
    assert.equal(children[index]!.signalCode, null, "the surviving runner was not signaled");
  };
  await assertResponsive(0);
  await assertResponsive(1);
  await assertCheckResponsive(1);
  const killedPid = Number(fs.readFileSync(path.join(tempPaths[0]!, "check.pid"), "utf8"));
  const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(killedPid)], { encoding: "utf8" }).trim());
  const owner = fs.readFileSync(path.join(tempPaths[0]!, ".owner"), "utf8").trim();
  const command = fs.readFileSync(`/proc/${killedPid}/cmdline`, "utf8");
  assert.ok(killedPid > 1 && group === killedPid && command.includes(owner), "only the owned check group is signaled");
  if (failure === "killed") process.kill(-killedPid, "SIGKILL");
  else fs.writeFileSync(`${reports[0]}.vanish`, "vanish");
  const cleanupDeadline = Date.now() + 30_000;
  while (fs.existsSync(tempPaths[0]!) && Date.now() < cleanupDeadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fs.existsSync(tempPaths[0]!), false, "the killed check's temp directory was removed");
  const childExitDeadline = Date.now() + 5_000;
  while (alive(ownedChildren[0]!, tags[0]!) && Date.now() < childExitDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(ownedChildren[0]!, tags[0]!), false, "the stopped run's detached child exited");
  assert.ok(fs.existsSync(path.join(tempPaths[1]!, "sonder-live-fixture")), "the other check is untouched");
  assert.ok(alive(ownedChildren[1]!, tags[1]!), "the other detached child remains alive");
  await assertResponsive(1);
  await assertCheckResponsive(1);
  assert.equal(fs.readFileSync(path.join(unrelated, "keep"), "utf8"), "other run");
  children[1]!.kill("SIGTERM");
  const finishDeadline = Date.now() + 30_000;
  while (fs.existsSync(tempPaths[1]!) && Date.now() < finishDeadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fs.existsSync(tempPaths[1]!), false, "the second check cleans its own temp directory");
  const secondChildExitDeadline = Date.now() + 5_000;
  while (alive(ownedChildren[1]!, tags[1]!) && Date.now() < secondChildExitDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(ownedChildren[1]!, tags[1]!), false, "the second run's detached child exited");
  assert.ok(fs.existsSync(unrelated), "unrelated storage was preserved");
  const exitDeadline = Date.now() + 15_000;
  while (children.some((child) => child.exitCode === null && child.signalCode === null) && Date.now() < exitDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(children.every((child) => child.exitCode !== null || child.signalCode !== null), "both check runners exited");
});

test("ci-stop stops a hung ci-ssh run and cleans up the remote run dir", async (t) => {
  const f = fixture(t);
  const env = ciStopHangEnv(f);

  const child = spawn("/bin/sh", ["-c", `exec bash scripts/ci-ssh.sh ${f.second}`], {
    cwd: f.repo,
    env,
    stdio: "ignore",
  });

  t.after(() => {
    if (child.exitCode !== null) return;
    try {
      if (child.pid) process.kill(child.pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  });

  const artifactRoot = path.join(f.repo, "artifacts", "ci", f.second);
  const deadline = Date.now() + 30_000;
  let pidFile = "";
  let remoteRunDir = "";
  while (Date.now() < deadline) {
    if (fs.existsSync(artifactRoot)) {
      for (const name of fs.readdirSync(artifactRoot)) {
        if (!name.startsWith("sonder-ci-")) continue;
        const candidate = path.join(artifactRoot, name, "ci-ssh.pid");
        if (fs.existsSync(candidate)) {
          pidFile = candidate;
          break;
        }
      }
    }
    const remoteDirs = fs.readdirSync(f.remote);
    if (remoteDirs.length === 1) remoteRunDir = remoteDirs[0]!;
    // A directory alone does not mean the runner is hung yet: stopping while
    // it is still starting can race with its next foreground SSH command.
    if (pidFile && remoteRunDir && f.read(f.logs.ssh).includes(" -- probe ")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(pidFile, "ci-ssh.pid was written");
  assert.ok(remoteRunDir, "remote run directory was created");
  assert.match(f.read(f.logs.ssh), / -- probe /, "the probe is running before it is stopped");
  const recordedPid = Number.parseInt(fs.readFileSync(pidFile, "utf8"), 10);
  assert.equal(recordedPid, child.pid, "ci-ssh.pid matches the wrapper bash process");

  const stopStarted = Date.now();
  const stop = spawnSync("bash", [path.join(f.repo, "scripts", "ci-stop.sh"), f.second], {
    cwd: f.repo,
    encoding: "utf8",
    timeout: 60_000,
    env,
  });
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  // Generous on purpose: a loaded 4-core host can need tens of seconds to deliver TERM and reap the fake runner (#282).
  assert.ok(Date.now() - stopStarted < 40_000, "ci-stop finished within 40s");

  const waitDeadline = Date.now() + 45_000;
  while (child.exitCode === null && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.notEqual(child.exitCode, null, "ci-ssh exited after ci:stop");
  assert.ok(child.exitCode === 130 || child.exitCode === 143, `exit ${child.exitCode}`);

  const remoteRunPath = path.join(f.remote, remoteRunDir);
  const sshLog = f.read(f.logs.ssh);
  assert.match(
    sshLog,
    new RegExp(` -- cleanup .*${remoteRunPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  // Cleanup is logged as soon as the stub starts; wait until rm finishes (#282).
  const remoteGoneDeadline = Date.now() + 30_000;
  let remoteEntries = fs.readdirSync(f.remote);
  while (remoteEntries.length > 0 && Date.now() < remoteGoneDeadline) {
    await new Promise((r) => setTimeout(r, 50));
    remoteEntries = fs.readdirSync(f.remote);
  }
  assert.deepEqual(remoteEntries, [], "remote run directory was removed");
  assert.equal(fs.existsSync(pidFile), false, "ci-ssh.pid removed after exit");
});

test("ci-stop does not kill a sibling in the launcher shell process group", async (t) => {
  const f = fixture(t);
  const env = { ...ciStopHangEnv(f), STUB_SSH_PROBE: "" };
  const sleeperPidFile = path.join(f.base, "sleeper.pid");
  const launcher = spawn(
    "bash",
    [
      "-c",
      `sleep 600 & echo $! >"${sleeperPidFile}"; bash scripts/ci-ssh.sh ${f.second}; exit $?`,
    ],
    { cwd: f.repo, env, stdio: "ignore" },
  );

  t.after(() => {
    if (launcher.pid) {
      try {
        process.kill(launcher.pid, "SIGKILL");
      } catch {
        /* exited */
      }
    }
    try {
      const sleeper = Number.parseInt(fs.readFileSync(sleeperPidFile, "utf8"), 10);
      if (sleeper) process.kill(sleeper, "SIGKILL");
    } catch {
      /* no sleeper */
    }
  });

  const artifactRoot = path.join(f.repo, "artifacts", "ci", f.second);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(artifactRoot)) {
      for (const name of fs.readdirSync(artifactRoot)) {
        if (name.startsWith("sonder-ci-") && fs.existsSync(path.join(artifactRoot, name, "ci-ssh.pid"))) {
          break;
        }
      }
    }
    if (fs.existsSync(sleeperPidFile) && fs.readdirSync(f.remote).length === 1) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(fs.existsSync(sleeperPidFile), "sleeper pid file");
  const sleeperPid = Number.parseInt(fs.readFileSync(sleeperPidFile, "utf8"), 10);
  assert.ok(Number.isFinite(sleeperPid) && sleeperPid > 0);

  const stop = spawnSync("bash", [path.join(f.repo, "scripts", "ci-stop.sh"), f.second], {
    cwd: f.repo,
    encoding: "utf8",
    timeout: 60_000,
    env,
  });
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);

  const waitDeadline = Date.now() + 45_000;
  while (launcher.exitCode === null && Date.now() < waitDeadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.notEqual(launcher.exitCode, null, "launcher exited after ci-ssh stopped");
  assert.ok(launcher.exitCode === 130 || launcher.exitCode === 143, `launcher exit ${launcher.exitCode}`);

  let sleeperAlive = false;
  try {
    process.kill(sleeperPid, 0);
    sleeperAlive = true;
  } catch {
    sleeperAlive = false;
  }
  assert.equal(sleeperAlive, true, "background sleep in the launcher shell was not signaled");
  try {
    process.kill(sleeperPid, "SIGKILL");
  } catch {
    /* already dead */
  }
});

test("a checkout whose scripts differ from the commit refuses with a clear message", (t) => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.repo, "scripts", "ci-ssh.sh"), "\n# stale local edit\n");
  const out = f.run(f.second, { STUB_SSH_MODE: "down" });
  assert.equal(out.status, 2, out.output);
  assert.match(out.output, /Refusing to run: scripts\/ci-ssh\.sh or scripts\/lib .* differ from commit/);
  assert.equal(f.localCheckCalls().length, 0);
});

test("SONDER_CI_ALLOW_STALE_SCRIPTS=1 overrides the stale-scripts refusal", (t) => {
  const f = fixture(t);
  fs.appendFileSync(path.join(f.repo, "scripts", "ci-ssh.sh"), "\n# stale local edit\n");
  const out = f.run(f.second, { STUB_SSH_MODE: "down", SONDER_CI_ALLOW_STALE_SCRIPTS: "1" });
  assert.equal(out.status, 0, out.output);
});

test("an unreachable host falls back to a local check of the same commit", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_SSH_MODE: "down" });
  assert.equal(out.status, 0, out.output);
  const local = f.localCheckCalls();
  assert.equal(local.length, 1);
  assert.match(local[0], new RegExp(`--ref ${f.second} --output-dir `));
  const record = f.result(f.second);
  assert.equal(record.mode, "local_fallback");
  assert.equal(record.commit, f.second);
  assert.equal(record.result, "passed");
});

// The fallback's own check is the real scripts/check-local.mjs (#887): the stubbed `npm run check` of the other
// tests never met the report directory ci-ssh.sh makes, so it never showed that the real check refuses it.
function useRealCheckLocal(f: ReturnType<typeof fixture>) {
  for (const name of ["check-local.mjs", "check-local-support.mjs", "known-failures.mjs"]) {
    fs.copyFileSync(path.resolve("scripts", name), path.join(f.repo, "scripts", name));
  }
  return {
    STUB_SSH_MODE: "down",
    STUB_NPM_MODE: "real-check",
    STUB_CHECK_LOCAL: path.join(f.repo, "scripts", "check-local.mjs"),
    // Where the check keeps its port lease and its snapshot: this test's own folder.
    TMPDIR: f.base,
  };
}

test("the local fallback gets past its report directory with the real check and starts its first stage", (t) => {
  const f = fixture(t);
  // The first stage (npm ci) fails at once, so the check ends after one stage instead of installing the project.
  const out = f.run(f.second, { ...useRealCheckLocal(f), STUB_CI_EXIT: "1" });
  assert.doesNotMatch(out.output, /already contains or reserves another run/, out.output);
  assert.match(out.output, /Stage 1\/\d+\] npm ci/, "the install stage started");
  assert.ok(f.read(f.logs.npm).split("\n").some((line) => / args=ci /.test(line)), "npm ci ran in the snapshot");
  const root = path.join(f.repo, "artifacts", "ci", f.second);
  const [dir] = fs.readdirSync(root);
  assert.ok(fs.existsSync(path.join(root, dir, "stage-started")));
  const report = JSON.parse(fs.readFileSync(path.join(root, dir, "report.json"), "utf8"));
  assert.equal(report.stages[0].name, "install");
  assert.notEqual(report.stages[0].status, "skipped");
  // The check ran and failed in a stage: that one is a verdict on the commit.
  assert.equal(f.result(f.second).result, "failed");
  assert.equal(out.status, 1, out.output);
});

test("the real check leaves its report and result files in the run's own directory", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { ...useRealCheckLocal(f), STUB_CI_EXIT: "0" });
  // Every later stage is this stub's `exit 0`, so the browser stage has no report and the check fails there;
  // what matters here is that the files readers look for are in the run's directory and the pid file is gone.
  const root = path.join(f.repo, "artifacts", "ci", f.second);
  const [dir] = fs.readdirSync(root);
  for (const name of ["report.json", "check-report.json", "ci-ssh-result.txt", "stage-started"]) {
    assert.ok(fs.existsSync(path.join(root, dir, name)), `${name} is in the run directory: ${out.output}`);
  }
  assert.equal(fs.existsSync(path.join(root, dir, "ci-ssh.pid")), false, "the pid file is removed at the end");
});

test("a local check that ends before any stage started is recorded as local_setup_failed, not as a failed check", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_SSH_MODE: "down", STUB_NPM_MODE: "fail", STUB_NPM_EXIT: "3" });
  assert.equal(out.status, 3, "the check's own exit status");
  assert.match(out.output, /before it started a stage; that is no verdict on the commit/);
  const record = f.result(f.second);
  assert.equal(record.mode, "local_fallback");
  assert.equal(record.result, "local_setup_failed");
  assert.equal(record.exit_code, "3");
  assert.match(f.read(f.logs.gh), /state=failure.*the local check did not start/);
});

test("a local check that failed in a stage is still recorded as failed", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_SSH_MODE: "down", STUB_NPM_MODE: "fail-after-stage", STUB_NPM_EXIT: "7" });
  assert.equal(out.status, 7, out.output);
  assert.equal(f.result(f.second).result, "failed");
});

test("a failing remote check is a failure and is never rerun locally", (t) => {
  const f = fixture(t);
  // The commit is not HEAD, which also proves the bundle carries it.
  const out = f.run(f.first, { STUB_NPM_MODE: "fail", STUB_NPM_EXIT: "7" });
  assert.equal(out.status, 7, out.output);
  assert.equal(f.localCheckCalls().length, 0);
  assert.equal(f.checkCalls().length, 1);
  assert.match(f.read(f.logs.gh), /state=failure/);
});

test("the remote wrapper writes the exit file when the check fails", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_NPM_MODE: "fail", STUB_NPM_EXIT: "7" });
  // Under `set -e` the wrapper stops before writing check.exit, the wait loop sees
  // a dead run and the status would be 4, not the check's own 7.
  assert.equal(out.status, 7, out.output);
  const record = f.result(f.second);
  assert.equal(record.exit_code, "7");
  assert.equal(record.result, "remote_check_failed");
  assert.deepEqual(fs.readdirSync(f.remote), [], "remote run directory is removed");
});

test("a dead remote run fails fast instead of waiting for the cap", (t) => {
  const f = fixture(t);
  const started = Date.now();
  const out = f.run(f.second, { STUB_NPM_MODE: "die", SONDER_CI_MAX_WAIT: "300" });
  assert.equal(out.status, 4, out.output);
  assert.ok(Date.now() - started < 30_000);
  assert.equal(f.result(f.second).result, "remote_run_died");
  assert.equal(f.localCheckCalls().length, 0);
  assert.match(f.read(f.logs.gh), /state=failure/);
});

test("a vanished remote run directory fails fast", (t) => {
  const f = fixture(t);
  const tmpRoot = path.join(f.base, "owned-tmp");
  fs.mkdirSync(tmpRoot);
  const out = f.run(f.second, { STUB_NPM_MODE: "vanish", SONDER_CI_MAX_WAIT: "300", SONDER_CI_TMPDIR: tmpRoot });
  assert.equal(out.status, 4, out.output);
  // Which detail the probe sees first depends on timing (run dir, pid file or the pid itself), so
  // the test checks the outcome, not one detail string.
  assert.match(out.output, /gone (run-dir|pid-file)|dead|remote_run_died/);
  assert.deepEqual(fs.readdirSync(tmpRoot), [], "the run's temp directory is removed even after its run directory vanishes");
});

test("three consecutive failed polls count as connectivity loss", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_NPM_MODE: "hang", STUB_SSH_PROBE: "fail", SONDER_CI_MAX_WAIT: "300" });
  assert.equal(out.status, 5, out.output);
  const probes = f.read(f.logs.ssh).split("\n").filter((line) => line.includes(" -- probe "));
  assert.equal(probes.length, 3);
  assert.equal(f.result(f.second).result, "host_connectivity_lost");
  assert.equal(f.localCheckCalls().length, 0);
  assert.deepEqual(fs.readdirSync(f.remote), [], "the hung run was stopped and removed");
});

test("the wait stops at the configured cap", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_NPM_MODE: "hang", SONDER_CI_MAX_WAIT: "1" });
  assert.equal(out.status, 124, out.output);
  assert.deepEqual(fs.readdirSync(f.remote), []);
});

test("a check cut off by the cap says which stage was running and how far it had come (#845)", (t) => {
  const f = fixture(t);
  fs.copyFileSync(path.resolve("scripts/check-local-support.mjs"), path.join(f.repo, "scripts", "check-local-support.mjs"));
  const out = f.run(f.second, { STUB_NPM_MODE: "hang-in-stage", SONDER_CI_MAX_WAIT: "2" });
  assert.equal(out.status, 124, out.output);
  const said = "cut off in stage 5 of 6, browser-changed-repeat: 3 of 70 test runs done (2 passed, 0 failed, 1 skipped)";
  assert.ok(out.output.includes(`The check was ${said}`), out.output);
  assert.equal(f.result(f.second).result, "timeout");
  assert.equal(f.result(f.second).cut_off, said);
});

test("the check runs at the host's shard count from its figures, unless the caller sets one", (t) => {
  const f = fixture(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.repo, encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(f.repo, "scripts", "ci-hosts.json"), JSON.stringify({ lisa: { host: "lisa", workerPython: "/opt/check/bin/python3", workerTorch: true, estimate: { fixedSeconds: 308, speed: 1, shards: 8, startSeconds: 80 } }, plain: { host: "plain" } }) + "\n");
  git("add", ".");
  git("commit", "-qm", "hosts");
  const sha = git("rev-parse", "HEAD");
  const shardsOf = () => fs.readFileSync(f.logs.npm, "utf8").trim().split("\n").filter((line) => line.includes("args=run check")).map((line) => /shards=(\S*) python=/.exec(line)?.[1]);
  assert.equal(f.run(sha, { SONDER_CI_HOST: "lisa" }).status, 0);
  assert.equal(f.run(sha, { SONDER_CI_HOST: "lisa", SONDER_BROWSER_SHARDS: "3" }).status, 0);
  assert.equal(f.run(sha, { SONDER_CI_HOST: "plain" }).status, 0);
  assert.deepEqual(shardsOf(), ["8", "3", ""], "from the figures; the caller's; the host's own count when it has no figures");
  // The interpreter for the worker's Python tests travels the same way: the host's, and none for a host that names none.
  const pythonOf = () => fs.readFileSync(f.logs.npm, "utf8").trim().split("\n").filter((line) => line.includes("args=run check")).map((line) => /python=(\S*) torch=(\S*)$/.exec(line)?.slice(1, 3).join(" torch="));
  assert.deepEqual(pythonOf(), ["/opt/check/bin/python3 torch=1", "/opt/check/bin/python3 torch=1", " torch="], "with what the host declares about torch");
});

test("a server the check left running in its checkout folder is stopped with the run, and the folder removed", (t) => {
  const f = fixture(t);
  const leftFile = path.join(f.base, "left-server");
  const out = f.run(f.second, { STUB_NPM_MODE: "leave-server", STUB_LEFT_SERVER: leftFile, SONDER_CI_MAX_WAIT: "2" });
  assert.equal(out.status, 124, out.output);
  const [pid, checkout] = fs.readFileSync(leftFile, "utf8").trim().split(" ");
  assert.match(checkout, /\/sonder-local-check-/);
  const alive = () => {
    try {
      return !/^\d+ \(.*\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  assert.equal(alive(), false, `the left server ${pid} is stopped`);
  assert.equal(fs.existsSync(checkout), false, "its checkout folder is removed");
  assert.deepEqual(fs.readdirSync(f.remote), []);
});

test("a host whose closed port does not refuse fails fast without running tests", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_LOOPBACK: "hang" });
  assert.equal(out.status, 3, out.output);
  assert.match(out.output, /loopback .* is broken/);
  assert.equal(f.checkCalls().length, 0);
  assert.equal(f.result(f.second).result, "host_loopback_broken");
});

test("a checkout fuller than SONDER_CI_DISK_MAX_PERCENT is recorded as disk_full before the bundle", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_DF_USE: "97" });
  assert.equal(out.status, 8, out.output);
  assert.match(out.output, /\[ci-ssh\] disk at 97%: free space before checks/);
  assert.doesNotMatch(out.output, /Creating git bundle|Could not create the git bundle/);
  assert.equal(f.result(f.second).result, "disk_full");
  assert.equal(f.result(f.second).exit_code, "8");
  assert.equal(f.checkCalls().length, 0);
  const root = path.join(f.repo, "artifacts", "ci", f.second);
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.endsWith(".bundle")), [], "no bundle made");
  assert.match(f.read(f.logs.gh), /state=failure/);
  assert.match(f.read(f.logs.gh), /disk full/);
});

test("a passing remote check passes", (t) => {
  const f = fixture(t);
  const out = f.run(f.second);
  assert.equal(out.status, 0, out.output);
  assert.equal(f.result(f.second).result, "passed");
  assert.ok(f.checkCalls()[0]!.includes(`base=${f.first}`), "the remote checkout has the original origin/main");
  assert.match(f.read(f.logs.gh), /state=success/);
});

test("when SONDER_CI_REMOTE_BASE is unset the remote run dir uses TMPDIR", (t) => {
  const f = fixture(t);
  const remoteTmp = path.join(f.base, "remote-tmpdir");
  fs.mkdirSync(remoteTmp);
  const out = f.run(f.second, { SONDER_CI_REMOTE_BASE: "", TMPDIR: remoteTmp });
  assert.equal(out.status, 0, out.output);
  assert.match(out.output, new RegExp(`Remote run directory: .*:${remoteTmp.replaceAll("/", "\\/")}\\/sonder-ci-`));
  assert.deepEqual(fs.readdirSync(remoteTmp), [], "the finished run is cleaned up");
});

test("SONDER_CI_REMOTE_BASE overrides the remote TMPDIR", (t) => {
  const f = fixture(t);
  const override = path.join(f.base, "override-base");
  fs.mkdirSync(override);
  const remoteTmp = path.join(f.base, "remote-tmpdir");
  fs.mkdirSync(remoteTmp);
  const out = f.run(f.second, { SONDER_CI_REMOTE_BASE: override, TMPDIR: remoteTmp });
  assert.equal(out.status, 0, out.output);
  assert.match(out.output, new RegExp(`Remote run directory: .*:${override.replaceAll("/", "\\/")}\\/sonder-ci-`));
  assert.doesNotMatch(
    out.output,
    new RegExp(`Remote run directory: .*:${remoteTmp.replaceAll("/", "\\/")}\\/sonder-ci-`),
  );
});

test("a relative remote TMPDIR is rejected before starting the check", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { SONDER_CI_TMPDIR: "relative-temp" });
  assert.equal(out.status, 4, out.output);
  assert.match(out.output, /Could not create the remote temporary directory/);
  assert.equal(f.checkCalls().length, 0);
  assert.deepEqual(fs.readdirSync(f.remote), []);
});

test("a remote check passes the WSL known-failures file by default", (t) => {
  const f = fixture(t);
  const out = f.run(f.second);
  assert.equal(out.status, 0, out.output);
  const calls = f.checkCalls();
  assert.equal(calls.length, 1);
  assert.match(
    calls[0],
    new RegExp(`--ref ${f.second} --known-failures tests/known-failures\\.wsl-host\\.json --output-dir `),
  );
});

test("SONDER_CI_KNOWN_FAILURES overrides the known-failures path", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { SONDER_CI_KNOWN_FAILURES: "tests/custom-known.json" });
  assert.equal(out.status, 0, out.output);
  assert.match(f.checkCalls()[0], /--known-failures tests\/custom-known\.json /);
  assert.doesNotMatch(f.checkCalls()[0], /known-failures\.wsl-host\.json/);
});

test("a bad known-failures path is rejected before the check starts", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { SONDER_CI_KNOWN_FAILURES: "../../etc/passwd" });
  assert.equal(out.status, 2, out.output);
  assert.match(out.output, /SONDER_CI_KNOWN_FAILURES must be a relative repository path/);
  assert.equal(f.checkCalls().length, 0);
});

test("a missing Playwright browser location stops the run before the check starts", (t) => {
  const f = fixture(t);
  const gone = path.join(f.browserCache, "chromium-9");
  const out = f.run(f.second, { STUB_BROWSER_DIRS: `${f.browserCache}/webkit-1 ${gone}` });
  assert.equal(out.status, 6, out.output);
  assert.ok(out.output.includes(`missing ${gone}`), out.output);
  assert.equal(f.checkCalls().length, 0);
  assert.equal(f.result(f.second).result, "host_browsers_missing");
  assert.match(f.read(f.logs.gh), /state=failure/);
  assert.deepEqual(fs.readdirSync(f.remote), [], "remote run directory is removed");
});

test("an empty list of expected browsers does not pass the gate", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_BROWSER_DIRS: " " });
  assert.equal(out.status, 6, out.output);
  assert.equal(f.checkCalls().length, 0);
});

test("missing WebKit system packages are listed with the install command and stop the run", (t) => {
  const f = fixture(t);
  const out = f.run(f.second, { STUB_DPKG_MISSING: "gstreamer1.0-gl:amd64 shared-mime-info" });
  assert.equal(out.status, 7, out.output);
  assert.match(
    out.output,
    /sudo apt-get install --no-install-recommends gstreamer1\.0-gl:amd64 shared-mime-info\n/,
  );
  assert.equal(f.checkCalls().length, 0);
  assert.equal(f.result(f.second).result, "host_webkit_packages_missing");
  assert.doesNotMatch(f.read(f.logs.ssh), /install-dependencies/);
});

test("a host with browsers and WebKit packages present proceeds to the check", (t) => {
  const f = fixture(t);
  const out = f.run(f.second);
  assert.equal(out.status, 0, out.output);
  assert.match(out.output, /webkit_package_check=pass/);
  assert.equal(f.checkCalls().length, 1);
  assert.match(f.read(f.logs.dpkg), /--show/);
});

test("a stalled bundle upload is cut at the transfer cap and counts as connectivity loss", (t) => {
  const f = fixture(t);
  const started = Date.now();
  const out = f.run(f.second, { STUB_SCP_MODE: "hang", SONDER_CI_TRANSFER_TIMEOUT: "1" });
  assert.equal(out.status, 5, out.output);
  assert.match(out.output, /Could not copy the bundle/);
  assert.ok(Date.now() - started < 20_000, "the upload was cut near the cap, not after the stub's 30 s sleep");
});

test("without SONDER_CI_DISPATCH the finished check is not recorded in history", (t) => {
  const f = fixture(t);
  const historyLog = path.join(f.base, "history.log");
  const historyStub = path.join(f.base, "history-stub.mjs");
  fs.writeFileSync(
    historyStub,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(historyLog)}, process.argv.slice(2).join(" ") + "\\n");\n`,
  );
  const out = f.run(f.second, { ORCA_HISTORY_SCRIPT: historyStub, STUB_SSH_MODE: "down" });
  assert.equal(out.status, 0, out.output);
  assert.equal(fs.existsSync(historyLog), false);
});

test("SONDER_CI_DISPATCH records ci:ssh on the named dispatch", (t) => {
  const f = fixture(t);
  const historyLog = path.join(f.base, "history.log");
  const historyStub = path.join(f.base, "history-stub.mjs");
  fs.writeFileSync(
    historyStub,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(historyLog)}, process.argv.slice(2).join(" ") + "\\n");\n`,
  );
  const out = f.run(f.second, {
    ORCA_HISTORY_SCRIPT: historyStub,
    SONDER_CI_DISPATCH: "ctx_worker",
    STUB_SSH_MODE: "down",
  });
  assert.equal(out.status, 0, out.output);
  const log = fs.readFileSync(historyLog, "utf8");
  assert.match(log, new RegExp(`record-check --dispatch ctx_worker --name ci:ssh --commit ${f.second} --result pass`));
  assert.match(out.output, /history: recorded ci:ssh on ctx_worker \(pass\)/);
});

test("a failed automatic history record-check does not change the ci-ssh exit code", (t) => {
  const f = fixture(t);
  const historyStub = path.join(f.base, "history-stub.mjs");
  fs.writeFileSync(historyStub, `console.error("stub record-check failed"); process.exit(1);\n`);
  const out = f.run(f.second, {
    ORCA_HISTORY_SCRIPT: historyStub,
    SONDER_CI_DISPATCH: "ctx_worker",
    STUB_SSH_MODE: "down",
  });
  assert.equal(out.status, 0, out.output);
  assert.match(out.output, /warning: automatic history record-check failed/);
});

test("tracked scripts/ci-hosts.json contains lisa and WSL entries", () => {
  const configPath = path.resolve("scripts/ci-hosts.json");
  assert.ok(fs.existsSync(configPath), "scripts/ci-hosts.json exists");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(config.lisa.host, "lisa");
  assert.equal(config.lisa.remoteBase, "/home/jahn/sonder-ci-tmp");
  assert.equal(config.lisa.tmpdir, "/home/jahn/sonder-ci-tmp");
  assert.equal(config.lisa.maxWait, 3600);
  assert.equal(config.lisa.maxParallel, 1);
  assert.equal(config.lisa.workerPython, "/home/jahn/sonder-ci-python/bin/python3");
  assert.equal(config.lisa.workerTorch, false);
  assert.equal(config["192.168.1.119"].host, "192.168.1.119");
  assert.equal(config["192.168.1.119"].remoteBase, "");
  assert.equal(config["192.168.1.119"].tmpdir, "");
  assert.equal(config["192.168.1.119"].maxWait, 1800);
  assert.equal(config["192.168.1.119"].maxParallel, 1);
});

test("config resolution: SONDER_CI_HOST=lisa uses SSD base without other env", (t) => {
  const f = fixture(t);
  const ssdBase = path.join(f.base, "lisa-ssd-base");
  fs.mkdirSync(ssdBase);
  fs.writeFileSync(
    path.join(f.repo, "scripts", "ci-hosts.json"),
    JSON.stringify({
      lisa: {
        host: "lisa",
        remoteBase: ssdBase,
        tmpdir: ssdBase,
        maxWait: 3600,
        maxParallel: 1,
      },
    }) + "\n",
  );
  const out = f.run(f.second, { SONDER_CI_HOST: "lisa" });
  assert.equal(out.status, 0, out.output);
  assert.match(
    out.output,
    new RegExp(`Remote run directory: lisa:${ssdBase.replaceAll("/", "\\/")}\\/sonder-ci-`),
  );
  assert.match(out.output, /Waiting for the check \(cap 3600s/);
  const sshLog = f.read(f.logs.ssh);
  assert.match(
    sshLog,
    new RegExp(` -- start [^ ]+ [^ ]+ [^ ]+ ${ssdBase.replaceAll("/", "\\/")}`),
  );
  assert.match(
    sshLog,
    new RegExp(` -- browser_check [^ ]+ ${ssdBase.replaceAll("/", "\\/")}`),
  );
});

test("the wait cap does not grow with the commit's changed browser specs: they are not repeated (#904)", (t) => {
  const f = fixture(t);
  // The check's support module is in the checkout, and the commit changes two specs since origin/main.
  fs.copyFileSync(path.resolve("scripts/check-local-support.mjs"), path.join(f.repo, "scripts", "check-local-support.mjs"));
  fs.mkdirSync(path.join(f.repo, "tests", "e2e"), { recursive: true });
  const tests = (count: number) => Array.from({ length: count }, (_item, index) => `test("t${index}", async () => {});`).join("\n");
  fs.writeFileSync(path.join(f.repo, "tests", "e2e", "long.spec.ts"), `// @projects firefox\n${tests(50)}\n`);
  fs.writeFileSync(path.join(f.repo, "tests", "e2e", "short.spec.ts"), `${tests(4)}\n`);
  fs.writeFileSync(path.join(f.repo, "tests", "e2e", "helper.ts"), "export const x = 1;\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.repo, encoding: "utf8" }).trim();
  git("add", ".");
  git("commit", "-qm", "specs");
  const third = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(f.repo, "scripts", "ci-hosts.json"), JSON.stringify({ lisa: { host: "lisa", maxWait: 3600, maxParallel: 1 } }) + "\n");
  git("add", ".");
  git("commit", "-qm", "hosts");
  const fourth = git("rev-parse", "HEAD");
  const plain = f.run(fourth, { SONDER_CI_HOST: "lisa" });
  assert.equal(plain.status, 0, plain.output);
  assert.match(plain.output, /Waiting for the check \(cap 3600s, poll every/);
  // Through the dispatcher the host's cap arrives as SONDER_CI_HOST_MAX_WAIT, and is used as it is.
  const dispatched = f.run(fourth, { SONDER_CI_HOST: "lisa", SONDER_CI_HOST_MAX_WAIT: "2000" });
  assert.equal(dispatched.status, 0, dispatched.output);
  assert.match(dispatched.output, /Waiting for the check \(cap 2000s, poll every/);
  // Set by hand, the cap is what was set.
  const byHand = f.run(fourth, { SONDER_CI_HOST: "lisa", SONDER_CI_MAX_WAIT: "900" });
  assert.equal(byHand.status, 0, byHand.output);
  assert.match(byHand.output, /Waiting for the check \(cap 900s, poll every/);
  assert.ok(third !== fourth);
});

test("config resolution: custom host config resolves remote base, tmpdir, max wait and parallel cap", (t) => {
  const f = fixture(t);
  const customBase = path.join(f.base, "custom-base");
  const customTmp = path.join(f.base, "custom-tmp");
  fs.mkdirSync(customBase);
  fs.mkdirSync(customTmp);
  fs.writeFileSync(
    path.join(f.repo, "scripts", "ci-hosts.json"),
    JSON.stringify({
      myhost: {
        host: "myhost",
        remote_base: customBase,
        TMPDIR: customTmp,
        max_wait: 2400,
        max_parallel: 2,
      },
    }) + "\n",
  );
  const out = f.run(f.second, { SONDER_CI_HOST: "myhost" });
  assert.equal(out.status, 0, out.output);
  assert.match(
    out.output,
    new RegExp(`Remote run directory: myhost:${customBase.replaceAll("/", "\\/")}\\/sonder-ci-`),
  );
  assert.match(out.output, /Waiting for the check \(cap 2400s/);
  const sshLog = f.read(f.logs.ssh);
  assert.match(
    sshLog,
    new RegExp(` -- start [^ ]+ [^ ]+ [^ ]+ ${customTmp.replaceAll("/", "\\/")}`),
  );
});

test("env override: SONDER_CI_* environment variables override host config settings", (t) => {
  const f = fixture(t);
  const configBase = path.join(f.base, "config-base");
  const overrideBase = path.join(f.base, "override-base");
  const configTmp = path.join(f.base, "config-tmp");
  const overrideTmp = path.join(f.base, "override-tmp");
  fs.mkdirSync(configBase);
  fs.mkdirSync(overrideBase);
  fs.mkdirSync(configTmp);
  fs.mkdirSync(overrideTmp);
  fs.writeFileSync(
    path.join(f.repo, "scripts", "ci-hosts.json"),
    JSON.stringify({
      lisa: {
        host: "lisa",
        remoteBase: configBase,
        tmpdir: configTmp,
        maxWait: 3600,
        maxParallel: 1,
      },
    }) + "\n",
  );
  const out = f.run(f.second, {
    SONDER_CI_HOST: "lisa",
    SONDER_CI_REMOTE_BASE: overrideBase,
    SONDER_CI_TMPDIR: overrideTmp,
    SONDER_CI_MAX_WAIT: "1200",
    SONDER_CI_MAX_PARALLEL: "3",
  });
  assert.equal(out.status, 0, out.output);
  assert.match(
    out.output,
    new RegExp(`Remote run directory: lisa:${overrideBase.replaceAll("/", "\\/")}\\/sonder-ci-`),
  );
  assert.match(out.output, /Waiting for the check \(cap 1200s/);
  const sshLog = f.read(f.logs.ssh);
  assert.match(
    sshLog,
    new RegExp(` -- start [^ ]+ [^ ]+ [^ ]+ ${overrideTmp.replaceAll("/", "\\/")}`),
  );
});

test("cleanup age filter: cleans sonder-* older than 24h, preserving newer dirs, non-sonder dirs, and running checks", (t) => {
  const f = fixture(t);
  const remoteTmp = path.join(f.base, "remote-tmp");
  fs.mkdirSync(remoteTmp);

  const staleDir = path.join(f.remote, "sonder-ci-stale");
  const recentDir = path.join(f.remote, "sonder-ci-recent");
  const nonSonderDir = path.join(f.remote, "other-ci-stale");
  const runningDir = path.join(f.remote, "sonder-ci-running");
  const tmpStaleDir = path.join(remoteTmp, "sonder-tmp-stale");

  fs.mkdirSync(staleDir);
  fs.mkdirSync(recentDir);
  fs.mkdirSync(nonSonderDir);
  fs.mkdirSync(runningDir);
  fs.mkdirSync(tmpStaleDir);

  const tOld = (Date.now() - 25 * 3600 * 1000) / 1000;
  fs.utimesSync(staleDir, tOld, tOld);
  fs.utimesSync(nonSonderDir, tOld, tOld);
  fs.utimesSync(runningDir, tOld, tOld);
  fs.utimesSync(tmpStaleDir, tOld, tOld);

  fs.writeFileSync(path.join(runningDir, "check.pid"), `${process.pid}\n`);

  const out = f.run(f.second, { SONDER_CI_REMOTE_TMP: remoteTmp });
  assert.equal(out.status, 0, out.output);

  assert.equal(fs.existsSync(staleDir), false, "sonder-ci-stale (>24h) removed");
  assert.equal(fs.existsSync(tmpStaleDir), false, "sonder-tmp-stale (>24h in remote tmp) removed");
  assert.equal(fs.existsSync(recentDir), true, "sonder-ci-recent (<24h) preserved");
  assert.equal(fs.existsSync(nonSonderDir), true, "other-ci-stale preserved");
  assert.equal(fs.existsSync(runningDir), true, "sonder-ci-running with active check.pid preserved");
  assert.equal(fs.existsSync(f.remote), true, "remote base directory preserved");
});

});
