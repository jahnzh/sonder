import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./temp-dir.ts";

function fixture(split = false, actual = false) {
  const cwd = tempDir("sonder-fleet-");
  mkdirSync(join(cwd, "scripts/lib"), { recursive: true });
  for (const name of ["ci-run.sh", "ci-ssh.sh", "ci-hosts.json", "ci-dispatch.mjs", "lib/ci-disk.sh", "lib/ci-history.sh", "lib/fleet.sh", "lib/ci-native.sh", "lib/full-budget.mjs", "lib/full-run.sh", "lib/full-browser.mjs", "lib/full-metrics.mjs", "test-browser.mjs"]) {
    copyFileSync(new URL("../scripts/" + name, import.meta.url), join(cwd, "scripts", name));
  }
  writeFileSync(join(cwd, "scripts/check-estimate.mjs"),
    'console.log("estimate ao fixed=600s browser=" + (process.env.ESTIMATE_SECONDS || 100) + "s repeat=0s")');
  copyFileSync(new URL("./fixtures/full-dispatch.mjs", import.meta.url), join(cwd, "transfer.mjs"));
  if (split) {
    mkdirSync(join(cwd, "tests"));
    writeFileSync(join(cwd, "tests/known-failures.wsl-host.json"), JSON.stringify({ version: 1, entries: [] }));
    for (const name of ["ci-targets.mjs", "ci-native.mjs", "check-local-support.mjs", "known-failures.mjs", "ci-nightly.mjs"]) {
      copyFileSync(new URL("../scripts/" + name, import.meta.url), join(cwd, "scripts", name));
    }
  } else writeFileSync(join(cwd, "scripts/ci-targets.mjs"), `
    const android = process.env.ANDROID === "1";
    console.log(JSON.stringify({ targets: android ? ["web", "android"] : ["web"], skipped: android ? [] : ["android"] }));
  `);
  const env = { PATH: cwd + ":" + process.env.PATH, HOME: cwd, SONDER_CI_POST_STATUS: "0", SONDER_CI_DISK_MAX_PERCENT: "100" };
  const run = (command, args, extra = {}) => spawnSync(command, args, { cwd, encoding: "utf8", env: { ...env, ...extra } });
  const stub = (name, body) => writeFileSync(join(cwd, name), '#!/bin/bash\necho "' + name + ' $*" >>calls\n' + body, { mode: 0o755 });
  stub("fleet", `case "$1" in
    reserve)
      if [[ -n $BUSY ]]; then echo "shlvl=$SHLVL" >>levels; exit 75; fi
      until_epoch=$(($(date +%s) + 5100))
      if [[ $3 == sonder-native-* ]]; then
        [[ $MODE != timeout ]] || exit 75
        until_epoch=$(($(date +%s) + 900))
        echo '{"host":"lisa","arch":"x86_64","exclusive":true,"label":"manual:'"$3"'","id":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","cpu":1,"mib":2048,"end":'"$until_epoch"'}'
        exit 0
      fi
      if [[ $3 == *-web-* ]]; then
        id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        if [[ $3 == *-web-2-* ]]; then
          [[ $MODE != second-timeout ]] || exit 75
          if [[ $MODE == term-checkpoint ]]; then
            runner=$(cat artifacts/ci/*/sonder-ci-*/ci-ssh.pid)
            supervisor=$(ps -o ppid= -p "$runner" | tr -d ' ')
            [[ $(ps -o comm= -p "$supervisor") == timeout ]] || exit 2
            ps -eo pgid,comm | grep -Eq "^ *$supervisor +tee$" || exit 2
            # GNU timeout forwards this TERM to its whole process group.
            kill -TERM "$supervisor"
            exit 75
          fi
          id=cccccccccccccccccccccccccccccccc
        fi
        echo '{"host":"ao","arch":"aarch64","exclusive":false,"label":"manual:'"$3"'","id":"'"$id"'","cpu":5,"mib":6144,"end":'"$until_epoch"'}'
        exit 0
      fi
      echo '{"host":"ao","arch":"aarch64","exclusive":false,"label":"manual:'"$3"'","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","cpu":3,"mib":3584,"end":'"$until_epoch"'}' ;;
    verify)
      if [[ $MODE == near-native && $2 == b* ]]; then touch near-expiry; fi
      exit 0 ;;
    release) [[ $MODE != release-unsafe || $2 != b* ]] ;;
    status) exit 0 ;;
    *) exit 2 ;;
  esac`);
  writeFileSync(join(cwd, "hostname"), "#!/bin/sh\necho andi\n", { mode: 0o755 });
  stub("ssh", "exit 255");
  stub("npm", "exit 1");
  if (actual) {
    copyFileSync(new URL("../scripts/check-local.mjs", import.meta.url), join(cwd, "scripts/check-local.mjs"));
    copyFileSync(new URL("./fixtures/full-remote.mjs", import.meta.url), join(cwd, "runtime.mjs"));
    mkdirSync(join(cwd, "tests/e2e"));
    const seconds = {};
    for (let i = 1; i <= 6; ++i) {
      const file = "tests/e2e/" + i + ".spec.ts";
      seconds[file] = 1;
      writeFileSync(join(cwd, file), "");
    }
    writeFileSync(join(cwd, "tests/e2e/spec-seconds.json"), JSON.stringify({ seconds }));
    for (const name of ["npm", "npx"]) stub(name, 'exec node "$HOME/runtime.mjs" "$@"');
    // Advance only the wall clock used to compute operation caps. Real
    // timeout processes must kill the deliberately stalled SCP or SSH.
    // A rerun of this fixture has 240 s, which the stopped one need not wait for.
    writeFileSync(join(cwd, "clock.cjs"), `
      if (process.env.MODE === "retry-stopped") {
        const { setTimeout: real } = globalThis;
        globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 240000 ? 1500 : ms, ...rest);
      }
      if (process.argv[2] === "limit" && require("node:fs").existsSync(process.env.HOME + "/near-expiry")) {
        const remaining = process.env.MODE === "near-report" ? 119 : 89;
        Date.now = () => Number(process.argv[4]) * 1000 - remaining * 1000;
      }
    `);
    env.NODE_OPTIONS = "--require=" + join(cwd, "clock.cjs");
  }
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "fixture"]]) {
    assert.equal(run("git", args).status, 0);
  }
  if (split) {
    assert.equal(run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"]).status, 0);
    // With TRACE_MODE the steps that handle traces run for real, on a "host" that is a directory of this fixture.
    stub("ssh", `if [[ -n $TRACE_MODE ]]; then
      run_dir=$HOME/remote/sonder-ci-fake
      case "\${!#}" in
        *" -- make_run_dir "*)
          mkdir -p "$run_dir/report/test-results/one" "$run_dir/report/test-results-rerun-1"
          echo trace >"$run_dir/report/test-results/one/trace.zip"
          echo rerun >"$run_dir/report/test-results-rerun-1/trace.zip"
          echo '{"ok":true,"result":"passed"}' >"$run_dir/report/report.json"
          echo log >"$run_dir/check.log"
          echo "$run_dir/sonder-local-check-full" >"$run_dir/report/checkout-dir"
          if [[ $TRACE_MODE == second ]]; then
            # A first batch copies no traces into its report. They wait in the checkout.
            mkdir "$run_dir/sonder-local-check-full"
            mv "$run_dir"/report/test-results* "$run_dir/sonder-local-check-full/"
          fi
          if [[ $STORE == blocked ]]; then echo file >"$HOME/remote/ci-traces-kept"; fi
          # A set of that name that is not empty is in the way of this one.
          if [[ $STORE == split ]]; then mkdir -p "$HOME/remote/ci-traces-kept/sonder-ci-fake-1/test-results-rerun-1/x"; fi
          if [[ $TRACE_MODE == running ]]; then rm -r "$run_dir"/report/*; fi
          echo "$run_dir"; exit 0 ;;
        *" -- has_report "*)
          # lost: the step never ran. late: it ran, but its answer did not come back.
          if [[ $HAS_REPORT == lost ]]; then cat >/dev/null; exit 255; fi
          bash -c "\${!#}" || exit
          [[ $HAS_REPORT != late ]] || exit 255
          exit 0 ;;
        *" -- probe "*)
          if [[ $TRACE_MODE == term || ( $TRACE_MODE == second && $SONDER_WEB_LEASES == *,* ) ]]; then kill -TERM "$(cat artifacts/ci/*/sonder-ci-*/ci-ssh.pid)"; echo running; exit 0; fi
          if [[ $TRACE_MODE == running ]]; then touch "$HOME/near-end"; echo running; exit 0; fi ;;
        *"systemctl --user stop"*)
          # The stopped check copies its traces before it exits.
          if [[ -f $HOME/near-end && -d $run_dir ]]; then mkdir -p "$run_dir/report/test-results/one"; echo trace >"$run_dir/report/test-results/one/trace.zip"; fi ;;
        *" -- cleanup "*)
          if [[ $CLEANUP == stuck ]]; then chmod a-w "$HOME/remote"; fi
          bash -c "\${!#}"; rc=$?
          chmod u+w "$HOME/remote"; exit $rc ;;
        *" -- traces "*) exec bash -c "\${!#}" ;;
      esac
    fi
    case "\${!#}" in
      *" -- make_run_dir "*) echo /tmp/sonder-ci-fake ;;
      *" -- probe "*)
        if [[ $SONDER_WEB_COUNT == 2 && $SONDER_WEB_LEASES != *,* ]]; then echo exited 77; else echo exited 76; fi ;;
      *"bash -c "*)
        cat >/dev/null
        [[ $MODE != disconnect ]] || exit 255
        node transfer.mjs native
        echo "\${RECEIPT/run-fixture/$SONDER_WEB_RUN}"
        [[ $MODE != late-* ]] || exit 255 ;;
    esac`);
    stub("scp", `if [[ "$*" == *"/report/."* || "$*" == *"/check.log "* ]]; then
      if [[ -n $TRACE_MODE && $* == *"/report/."* && -n $(ls -d "$HOME"/remote/sonder-ci-fake/report/test-results* 2>/dev/null) ]]; then exit 9; fi
      node transfer.mjs "\${!#}"
    elif [[ "$*" == *"/ci-traces-kept/"* || "$*" == *"/traces-aside/"* ]]; then
      if [[ $TRACE_MODE != copy ]]; then echo part >"\${!#}/cut.zip"; fi
      case $TRACE_MODE in
        slow) exec sleep 30 ;;
        fail) exit 1 ;;
        vanish) from="\${@: -2:1}"; from=\${from#*:}; rm -rf "\${from%/.}"; exit 1 ;;
        copy) from="\${@: -2:1}"; cp -r "\${from#*:}" "\${!#}" ;;
      esac
    fi`);
  }
  if (actual) {
    stub("ssh", `case "\${!#}" in
      *" -- make_run_dir "*) echo /tmp/sonder-ci-fake ;;
      *" -- start "*) cat >/dev/null; node runtime.mjs start ;;
      *" -- probe "*) echo exited "$(cat remote/exit)" ;;
      *" -- has_report "*) if [[ $MODE == near-report ]]; then touch near-expiry; fi ;;
      *"bash -c "*)
        cat >/dev/null
        if [[ $MODE == near-native ]]; then sleep 15; fi
        node runtime.mjs native ;;
    esac`);
    stub("scp", `if [[ "$*" == *"/report/."* || "$*" == *"/check.log "* ]]; then
      if [[ $MODE == near-report && $* == *"/report/."* ]]; then sleep 15; fi
      if [[ $MODE == near-log && $* == *"/check.log "* ]]; then sleep 15; fi
      if [[ $MODE == near-log && $* == *"/report/."* ]]; then touch near-expiry; fi
      node runtime.mjs transfer "\${!#}"
    fi`);
  }
  return {
    cwd,
    run,
    shell: (cmd) => run("bash", ["-c", cmd]),
    ci: (args, extra) => run("bash", ["scripts/ci-run.sh", ...args], extra),
    calls: () => readFileSync(join(cwd, "calls"), "utf8"),
  };
}

test("CI queues once with fleet, then releases on SSH failure without a local fallback", () => {
  const f = fixture();
  const result = f.ci(["HEAD"]);
  assert.equal(result.status, 5, result.stdout + result.stderr);
  const calls = f.calls();
  assert.match(calls, /^fleet reserve .*--host ao --arch aarch64 --cpu 3 --mib 3584 .*--wait 3600/m);
  assert.match(calls, /fleet verify .*\nssh .*ao true\nfleet release /);
  assert.doesNotMatch(calls, /exclusive|npm |sonder-ci-probe/);
});

test("fleet owns queue status and a queue timeout starts no runner", () => {
  const f = fixture();
  assert.equal(f.ci(["--status"]).status, 0);
  assert.equal(f.ci(["HEAD"], { BUSY: "1", SONDER_CI_QUEUE_TIMEOUT: "5" }).status, 75);
  assert.match(f.calls(), /^fleet status\nfleet reserve .*--wait 5\n$/);
});

test("an unexpected host for a pinned job releases only its own unused lease", () => {
  const f = fixture();
  const result = f.ci(["HEAD"], { SONDER_CI_HOSTS: "lisa" });
  assert.equal(result.status, 75, result.stdout + result.stderr);
  assert.match(f.calls(), /--host lisa --arch x86_64 .*\nfleet release a{32}\n$/);
  assert.doesNotMatch(f.calls(), /ssh |npm /);
});

test("Android requires lisa, splitting default land and full checks before reserving lisa", () => {
  const f = fixture();
  const pinned = f.ci(["HEAD"], { ANDROID: "1", SONDER_CI_HOSTS: "ao" });
  assert.equal(pinned.status, 2);
  assert.match(pinned.stderr, /Android checks require lisa/);
  for (const args of [["HEAD"], ["--level", "full", "HEAD"]]) {
    assert.equal(f.ci(args, { ANDROID: "1", BUSY: "1" }).status, 75);
  }
  assert.match(f.calls(), /^fleet reserve .*--host ao --arch aarch64 --cpu 3 --mib 3584 /);
  assert.equal(f.calls().match(/--host ao /g).length, 2);
  assert.equal(f.ci(["--level", "full", "HEAD"], { ANDROID: "1", SONDER_CI_HOSTS: "lisa" }).status, 2);
  assert.equal(f.ci(["HEAD"], { ANDROID: "1", SONDER_CI_HOSTS: "lisa", BUSY: "1" }).status, 75);
  assert.match(f.calls(), /\nfleet reserve .*--host lisa --arch x86_64 --cpu 3 --mib 3584 --exclusive .*\n$/);
});

test("full refuses stale aggregation scripts before requesting any lease", () => {
  const f = fixture();
  assert.equal(f.shell("echo stale >>scripts/lib/ci-native.sh").status, 0);
  const result = f.ci(["--level", "full", "HEAD"], { ANDROID: "1" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Stale full runner/);
  assert.equal(f.shell("test ! -e calls").status, 0);
});

test("the check service enforces its allocation and stops before expiry", () => {
  const f = fixture();
  const command = f.shell("source scripts/lib/fleet.sh && fleet_reserve check ao 3 3584 7100 && fleet_command detached");
  assert.equal(command.status, 0, command.stderr);
  assert.match(command.stdout, /--unit=fleet-a{32}\.service .*KillMode=control-group -p CPUQuota=300% -p MemoryMax=3584M -p MemorySwapMax=0 -p TasksMax=768 /);
  for (const [label, host, cpu, mib, tasks] of [["check-web-1", "ao", 5, 6144, 1536], ["sonder-native-check", "lisa", 1, 2048, 768]]) {
    const full = f.shell(`source scripts/lib/fleet.sh && WEB_COUNT=2 && fleet_reserve ${label} ${host} ${cpu} ${mib} 900 && fleet_command`);
    assert.equal(full.status, 0, full.stderr);
    assert.match(full.stdout, new RegExp(`-p CPUQuota=${cpu}00% -p MemoryMax=${mib}M -p MemorySwapMax=0 -p TasksMax=${tasks} -p OOMPolicy=continue -p Nice=10 `));
  }
  // A land check has no reader for the memory counters, so a process killed for memory must stop it.
  for (const [host, web] of [["ao", "unset WEB_COUNT"], ["ao", "WEB_COUNT=0"], ["lisa", "unset WEB_COUNT"], ["lisa", "WEB_COUNT=0"]]) {
    const land = f.shell(`source scripts/lib/fleet.sh && ${web} && FLEET_ID=x FLEET_HOST=${host} FLEET_CPU=3 FLEET_MIB=3584 FLEET_END=$(($(date +%s)+900)) && fleet_command`);
    assert.equal(land.status, 0, land.stderr);
    assert.match(land.stdout, /-p MemoryMax=3584M -p MemorySwapMax=0 -p TasksMax=768 -p Nice=10 /);
    assert.doesNotMatch(land.stdout, /OOMPolicy/);
  }
  assert.equal(f.shell("source scripts/lib/fleet.sh && FLEET_END=$(($(date +%s)+30)) fleet_command detached").stdout, "false\n");
});

test("a check on ao is held to one core more than its CPUs, on lisa to none", () => {
  const f = fixture();
  const cores = (host, cpu) => f.shell(`source scripts/lib/fleet.sh; FLEET_HOST=${host} FLEET_CPU=${cpu}; fleet_cores`).stdout;
  assert.equal(cores("ao", 5), "6\n");
  assert.equal(cores("ao", 3), "4\n");
  assert.equal(cores("lisa", 3), "");
});

test("a check takes the cores no other check is held to, and shares only when none are left", () => {
  const f = fixture();
  const pick = (count, ...lines) => {
    const result = f.shell(`source scripts/lib/fleet.sh; printf '%s\\n' ${lines.join(" ")} | fleet_pick_cores ${count}`);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(pick(6, "0-11"), "0,1,2,3,4,5");
  // A second run beside the first, and a third in the gap between them.
  assert.equal(pick(6, "0-11", "0-5"), "6,7,8,9,10,11");
  assert.equal(pick(4, "0-11", "0-5"), "6,7,8,9");
  assert.equal(pick(4, "0-11", "0-1,4,6-9"), "2,3,5,10");
  // Two cores free, so two are shared, with one run and not with two.
  assert.equal(pick(4, "0-11", "0-5", "4-9"), "10,11,0,1");
  // A job on every core changes nothing.
  assert.equal(pick(4, "0-11", "0-11", "0-3"), "4,5,6,7");
  // Only the cores this run may use; as many as it may use or more is no limit.
  assert.equal(pick(2, "4-7", "0-5"), "6,7");
  assert.equal(pick(12, "0-11"), "");
});

test("the check holds itself and what it starts to its cores, and runs without the limit when it cannot", () => {
  const f = fixture();
  const run = (script, env = {}) => f.run("bash", ["-c", "source scripts/lib/fleet.sh; " + script], { XDG_RUNTIME_DIR: f.cwd, ...env });
  // Another check, held to the first core this test may use. The list is read under the lock and with a time limit.
  writeFileSync(join(f.cwd, "systemctl"), `#!/bin/bash
    if [[ $(ps -o comm= -p $PPID) == timeout ]]; then echo limited >>pin-calls; fi
    flock -n sonder-cores.lock true || echo locked >>pin-calls
    echo 0; echo; echo $other\n`, { mode: 0o755 });
  const first = "all=$(sed -n 's/^Cpus_allowed_list:[[:space:]]*//p' /proc/self/status); one=${all%%[-,]*}; ";
  const other = "taskset -c $one sleep 20 & export other=$!; " +
    "until grep -q $'^Cpus_allowed_list:[[:space:]]*'$one'$' /proc/$other/status; do sleep 0.02; done; ";
  const cores = Number(f.run("nproc", []).stdout);
  if (cores > 2) {
    const held = run(first + other + "fleet_pin 1; echo child=$(sed -n 's/^Cpus_allowed_list:[[:space:]]*//p' /proc/self/status) first=$one; kill $other");
    const [, chosen, child, one] = held.stdout.match(/^cores=(\d+)\nchild=(\d+) first=(\d+)$/m) ?? [];
    assert.ok(chosen, held.stdout + held.stderr);
    assert.equal(child, chosen);
    assert.notEqual(chosen, one);
    assert.equal(readFileSync(join(f.cwd, "pin-calls"), "utf8"), "limited\nlocked\n");
  }
  // The next check waits for the lock, so it sees the cores this one took.
  assert.equal(run("fleet_pin 1 >/dev/null; flock -n sonder-cores.lock true; echo rc=$?").stdout, "rc=0\n");
  const refused = run("taskset() { return 1; }; fleet_pin 1; echo rc=$?");
  assert.match(refused.stdout, /^cores=all \(could not hold the check to 1\)\nrc=0$/m);
});

test("native receipt distinguishes setup and npm errors from JUnit failures", () => {
  const f = fixture();
  const result = f.shell(`
    set -eu
    source scripts/lib/ci-native.sh
    ROOT=$PWD
    LOCAL_REPORT_DIR=$PWD
    FULL_SHA=$(git rev-parse HEAD)
    mkdir -p sonder-ci-tmp dist
    echo web >dist/index.html
    tar cf dist.tar dist
    echo -e '#!/bin/bash\\necho lisa' >hostname
    echo -e '#!/bin/bash\\nexit "$NPM_RC"' >npm
    cat >scripts/check-android.sh <<'SCRIPT'
if [[ $MODE == setup ]]; then exit 2; fi
dir=android/app/build/test-results/testDebugUnitTest
mkdir -p "$dir"
echo "<testsuite tests='3' failures='$FAILURES' skipped='1' errors='0'/>" >"$dir/TEST-one.xml"
exit "$FAILURES"
SCRIPT
    git add scripts/check-android.sh
    git -c user.name=t -c user.email=t@example.com commit -qm android
    FULL_SHA=$(git rev-parse HEAD)
    node() { if [[ $3 == prepare ]]; then echo "$(sha256sum dist.tar | cut -d' ' -f1) run-test"; fi; }
    fleet_reserve() { [[ $2 == lisa && $3 == 1 && $4 == 2048 && $5 == 900 ]]; }
    fleet_command() { :; }
    FLEET_HOST=lisa
    ssh() { bash -c "\${!#}"; }
    for MODE in npm setup failed passed; do
      export MODE NPM_RC=0 FAILURES=0
      if [[ $MODE == npm ]]; then NPM_RC=7; fi
      if [[ $MODE == failed ]]; then FAILURES=1; fi
      run_native_stage || { cat android.log >&2; exit 1; }
      cat android.json
    done
  `);
  assert.equal(result.status, 0, result.stderr);
  const receipts = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(receipts.map(r => [r.phase, r.exitCode, r.junit.tests, r.junit.failures]),
    [["npm", 7, 0, 0], ["android", 2, 0, 0], ["tests", 1, 3, 1], ["tests", 0, 3, 0]]);
});

// The pending web report, the native receipt and the arguments of one stubbed full run.
function splitRun(f, failedStage, mode) {
  const sha = f.shell("git rev-parse HEAD").stdout.trim();
  const startedAt = new Date().toISOString();
  const identity = { sha, runId: "run-fixture", startedAt, distSha256: createHash("sha256").update("build").digest("hex") };
  const pending = {
    ...identity, level: "full", ok: false, result: "awaiting_android", webResult: failedStage ? "failed" : "passed",
    failedStage, selection: { baseSha: sha, browser: "full", targets: ["web", "android", "cpu", "wsl", "modal", "contract"] },
    workerChecks: { required: true, results: { cpu: "passed", wsl: "passed", modal: "passed", contract: "passed" } },
    stages: ["install", "build", "android-input", "unit", "browser"].map(name =>
      ({ name, status: name === failedStage ? "failed" : "passed" })),
  };
  const phase = ["android", "npm"].includes(mode) ? mode : "tests";
  const passed = mode === "two" || mode === "passed" || mode === "late-passed";
  const receipt = {
    ...identity, host: "lisa", completedAt: startedAt, exitCode: passed ? 0 : 1, phase,
    junit: { tests: phase === "tests" ? 1 : 0, failures: phase === "tests" && !passed ? 1 : 0, errors: 0, skipped: 0 },
  };
  if (mode === "invalid" || mode === "late-invalid") receipt.runId = "run-stale";
  const args = ["--level", "full", "HEAD"];
  if (mode === "wrong-sha") pending.sha = "0".repeat(40);
  const second = mode === "conflict" ? { ...pending, runId: "run-other" } : pending;
  const env = { MODE: mode, ESTIMATE_SECONDS: ["two", "second-timeout", "term-checkpoint"].includes(mode) ? "7333" : "100", PENDING: JSON.stringify(pending),
    SECOND: mode === "truncated" ? "{" : JSON.stringify(second),
    RECEIPT: mode === "late-malformed" ? "{" : JSON.stringify(receipt) };
  return { args, env, sha, receipt };
}

// Exercise ci-run, ci-ssh, receipt validation and the next dispatch together.
// SSH, SCP and fleet are local stubs. No host is contacted by this fixture.
for (const [failedStage, mode, nativeError, expectedExit] of [
  ["unit", "timeout", "host_admission_timeout", 1],
  ["browser", "disconnect", "host_connectivity_lost", 1],
  ["browser", "partial", "invalid_input", 1],
  ["unit", "partial-report", "invalid_input", 1],
  ["browser", "truncated", "invalid_input", 1],
  ["unit", "late-failed", "host_connectivity_lost", 1],
  ["unit", "conflict", null, 4],
  ["browser", "wrong-sha", null, 4],
  ["unit", "invalid", "invalid_receipt", 1],
  ["browser", "android", "android", 1],
  [null, "timeout", "host_admission_timeout", 75],
  [null, "disconnect", "host_connectivity_lost", 5],
  [null, "partial", "invalid_input", 4],
  [null, "partial-report", "invalid_input", 4],
  [null, "partial-dist", "invalid_input", 4],
  [null, "late-failed", "host_connectivity_lost", 1],
  [null, "late-passed", "host_connectivity_lost", 5],
  [null, "late-invalid", "host_connectivity_lost", 5],
  [null, "late-malformed", "host_connectivity_lost", 5],
  [null, "invalid", "invalid_receipt", 4],
  [null, "android", "android", 4],
  [null, "npm", "npm", 4],
  [null, "failed", null, 1],
  [null, "passed", null, 0],
  [null, "two", null, 0],
  [null, "missing-counters", "invalid_input", 4],
  ["unit", "second-timeout", "invalid_input", 1],
  ["unit", "term-checkpoint", "invalid_input", 1],
  ["unit", "missing-probe", null, 1],
  [null, "missing-probe", "invalid_input", 4],
  ["unit", "unsafe-counters", null, 1],
  [null, "second-timeout", "invalid_input", 75],
]) {
  test(`split dispatch with ${failedStage ?? "clean web"} and native ${mode} records the correct retry policy`, () => {
    const f = fixture(true);
    const { args, env, sha, receipt } = splitRun(f, failedStage, mode);
    const run = f.ci(args, env);
    assert.equal(run.status, expectedExit, run.stdout + run.stderr);
    const dir = f.shell('echo artifacts/ci/*/sonder-ci-*/').stdout.trim();
    const read = name => readFileSync(join(f.cwd, dir, name), "utf8");
    if (mode === "conflict" || mode === "wrong-sha") {
      assert.match(read("ci-ssh-result.txt"), /result=remote_setup_failed/);
      assert.doesNotMatch(f.calls(), /fleet reserve .*sonder-native-/);
      assert.equal(JSON.parse(read("check-report.json")).result, "incomplete");
      assert.equal(f.ci(args, { BUSY: "1" }).status, 75);
      return;
    }
    assert.equal(read("report.json"), read("check-report.json"));
    const report = JSON.parse(read("report.json"));
    assert.equal(report.androidComplete, !nativeError);
    assert.equal(report.nativeError, nativeError);
    const nativeFailed = ["failed", "late-failed", "unsafe-counters"].includes(mode) || (mode === "missing-probe" && !!failedStage);
        if (mode === "unsafe-counters") assert.deepEqual(report.limitEvents, ["web-lease-1.log memory.events.oom=1"]);
    assert.equal(report.failedStage, failedStage ?? (nativeFailed ? "android" : null));
    if (["second-timeout", "term-checkpoint"].includes(mode)) {
      assert.doesNotMatch(f.calls().split("fleet release " + "a".repeat(32)).at(-1), /ssh |scp /);
      if (mode === "term-checkpoint") assert.equal(report.webError, "interrupted");
    }
    const android = report.stages.at(-1);
    assert.equal(android.status, nativeFailed ? "failed" : nativeError ? "incomplete" : "passed");
    if (mode === "late-failed" || mode === "late-passed") assert.deepEqual(android.junit, receipt.junit);
    if (mode === "late-invalid" || mode === "late-malformed") assert.equal(android.junit, undefined);
    assert.equal(report.result, expectedExit === 1 ? "failed" : nativeError ? "incomplete" : "passed");
    assert.equal(report.ok, expectedExit === 0);
    const result = { 0: "passed", 1: "remote_check_failed", 4: "remote_setup_failed", 5: "host_connectivity_lost", 75: "host_admission_timeout" };
    assert.ok(read("ci-ssh-result.txt").includes("result=" + result[expectedExit] + "\n"));
    if (mode === "two") {
      const adapter = JSON.parse(readFileSync(new URL("./fixtures/full-fleet.json", import.meta.url)));
      const expected = adapter.sequence.map(args => "fleet " + args.join(" ").replace(adapter.sha.slice(0, 12), sha.slice(0, 12)));
      assert.deepEqual(f.calls().split("\n").filter(line => line.startsWith("fleet ")), expected);
      assert.equal(report.browserBatches.length, 2);
      assert.match(f.calls(), /fleet release a{32}\nfleet reserve .*web-2-of-2 .*--host ao .*--cpu 5 --mib 6144 --seconds 5100 --wait 1800/);
      assert.match(f.calls(), /fleet release c{32}\nfleet reserve .*sonder-native-/);
      assert.equal(f.calls().match(/ -- setup /g).length, 1);
    } else if (mode.startsWith("partial") || (mode === "missing-probe" && !failedStage) || ["missing-counters", "second-timeout", "term-checkpoint", "truncated"].includes(mode)) assert.doesNotMatch(f.calls(), /fleet reserve .*sonder-native-/);
    else assert.match(f.calls(), /fleet release a{32}\nfleet reserve .*sonder-native-/);
    const next = f.ci(args, { BUSY: "1" });
    assert.equal(next.status, expectedExit === 1 ? 1 : 75, next.stdout + next.stderr);
    if (expectedExit === 1) assert.match(next.stdout + next.stderr, /already failed/);
  });
}

// The traces come after the results and never decide the run or keep Android from starting.
for (const [traces, mode, failedStage, expectedExit] of [
  ["slow", "two", null, 0],
  ["fail", "passed", null, 0],
  ["fail", "passed", "browser", 1],
  ["copy", "passed", null, 0],
  ["copy", "partial", null, 4],
]) {
  test(`full traces: ${traces} with ${failedStage ?? "clean web"} and results ${mode}`, () => {
    const f = fixture(true);
    const { args, env } = splitRun(f, failedStage, mode);
    const run = f.ci(args, { ...env, TRACE_MODE: traces, SONDER_CI_TRACE_TIMEOUT: traces === "slow" ? "1" : "20" });
    const log = run.stdout + run.stderr;
    assert.equal(run.status, expectedExit, log);
    const dir = join(f.cwd, f.shell("echo artifacts/ci/*/sonder-ci-*/").stdout.trim());
    const kept = join(f.cwd, "remote/ci-traces-kept/sonder-ci-fake-1");
    const note = readFileSync(join(dir, "trace-transfer.txt"), "utf8");
    const calls = f.calls();
    assert.ok(!existsSync(join(f.cwd, "remote/sonder-ci-fake")), "the run directory itself is gone");
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
    if (mode === "partial") {
      // The results' own failure still fails the run; the traces wait on the host.
      assert.equal(report.webError, "remote_setup_failed");
      assert.doesNotMatch(calls, /scp .*ci-traces-kept|fleet reserve .*sonder-native-/);
    } else {
      assert.equal(report.androidComplete, true);
      assert.equal(report.failedStage, failedStage);
      const order = [/scp .*\/report\/\./, /scp .*\/check\.log /, /scp .*\/ci-traces-kept\//, /fleet release a{32}/, /fleet reserve .*sonder-native-/]
        .map(pattern => calls.search(pattern));
      assert.ok(order.every((at, i) => at >= 0 && (!i || at > order[i - 1])), order.join());
    }
    if (traces === "copy" && mode === "passed") {
      assert.match(note, /state=copied/);
      assert.equal(readFileSync(join(dir, "test-results/one/trace.zip"), "utf8"), "trace\n");
      assert.ok(!existsSync(kept) && !existsSync(join(dir, "traces-incomplete-1")));
    } else {
      assert.match(note, /state=kept host=ao path=\S+ bytes=\d+ reason="/);
      assert.match(note, traces === "slow" ? /too slow/ : mode === "partial" ? /results did not arrive/ : /copy failed with status 1/);
      assert.match(log, /Traces of batch 1: state=kept/);
      assert.equal(readFileSync(join(kept, "test-results/one/trace.zip"), "utf8"), "trace\n");
      assert.equal(readFileSync(join(kept, "test-results-rerun-1/trace.zip"), "utf8"), "rerun\n");
      assert.ok(!existsSync(join(dir, "test-results")), "a part is never taken for the whole");
    }
  });
}

// Traces that never got as far as their own copy must outlive the clean-up, and a note must say where they are.
for (const [name, env, expectedExit, expected] of [
  ["the step that sets them aside failed", { TRACE_MODE: "copy", HAS_REPORT: "lost" }, 4, "kept"],
  ["that step's answer was lost", { TRACE_MODE: "copy", HAS_REPORT: "late" }, 4, "kept"],
  ["the run was interrupted before retrieval", { TRACE_MODE: "term" }, 143, "kept"],
  ["ci-traces-kept is unusable and the copy arrives", { TRACE_MODE: "copy", STORE: "blocked" }, 0, "copied"],
  ["ci-traces-kept is unusable and the copy fails", { TRACE_MODE: "fail", STORE: "blocked" }, 0, "no_store"],
  ["the set is gone", { TRACE_MODE: "vanish" }, 0, "missing"],
  ["the set is over the size limit", { TRACE_MODE: "fail", SONDER_CI_TRACE_KEEP_MIB: "0" }, 0, "size"],
]) {
  test("full traces: " + name, () => {
    const f = fixture(true);
    const { args, env: base } = splitRun(f, null, "passed");
    const run = f.ci(args, { ...base, ...env });
    const log = run.stdout + run.stderr;
    assert.equal(run.status, expectedExit, log);
    const dir = join(f.cwd, f.shell("echo artifacts/ci/*/sonder-ci-*/").stdout.trim());
    const kept = join(f.cwd, "remote/ci-traces-kept/sonder-ci-fake-1");
    const note = readFileSync(join(dir, "trace-transfer.txt"), "utf8");
    assert.ok(!existsSync(join(f.cwd, "remote/sonder-ci-fake")), "the run directory itself is gone");
    assert.equal(existsSync(join(dir, "test-results/one/trace.zip")), expected === "copied");
    assert.equal(existsSync(join(kept, "test-results-rerun-1/trace.zip")), expected === "kept");
    if (expected === "kept") {
      assert.ok(note.includes(`state=kept host=ao path=${kept} bytes=`), note);
      assert.match(note, /fetch: scp -r ao:/);
      assert.equal(readFileSync(join(kept, "test-results/one/trace.zip"), "utf8"), "trace\n");
      // The results were never copied either: kept with the traces, apart from anything a verdict is read from.
      assert.ok(note.includes(`state=kept what=results host=ao path=${kept}/uncounted-results bytes=`), note);
      assert.match(note, /they do not count as a result/);
      assert.match(readFileSync(join(kept, "uncounted-results/report/report.json"), "utf8"), /"ok":true/);
      assert.equal(readFileSync(join(kept, "uncounted-results/check.log"), "utf8"), "log\n");
      const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
      assert.equal(report.ok, false);
      assert.equal(report.result, "incomplete");
    } else if (expected === "copied") {
      assert.match(note, /state=copied/);
      assert.doesNotMatch(note, /state=(kept|lost)/);
    } else {
      assert.match(note, { no_store: /state=lost .*ci-traces-kept cannot be used/, missing: /state=lost .*cause unknown/, size: /state=lost .*may take 0 MiB in total/ }[expected]);
      assert.equal(note.match(/state=lost/g).length, 1);
      if (expected === "missing") assert.doesNotMatch(note, /MiB/);
    }
    if (expectedExit === 0) assert.doesNotMatch(note, /what=results/);
    if (expectedExit === 0) assert.match(f.calls(), /scp -C -q .*\/report\/\.[^]*scp -C -q .*\/check\.log/);
  });
}

test("full traces: those of batch 1 wait in the checkout and outlive a run that is interrupted in batch 2", () => {
  const f = fixture(true);
  const { args, env } = splitRun(f, null, "two");
  const run = f.ci(args, { ...env, TRACE_MODE: "second" });
  assert.equal(run.status, 143, run.stdout + run.stderr);
  const dir = join(f.cwd, f.shell("echo artifacts/ci/*/sonder-ci-*/").stdout.trim());
  const kept = join(f.cwd, "remote/ci-traces-kept/sonder-ci-fake-2");
  assert.ok(!existsSync(join(f.cwd, "remote/sonder-ci-fake")), "the run directory itself is gone");
  assert.equal(readFileSync(join(kept, "checkout/test-results/one/trace.zip"), "utf8"), "trace\n");
  assert.equal(readFileSync(join(kept, "checkout/test-results-rerun-1/trace.zip"), "utf8"), "rerun\n");
  assert.ok(readFileSync(join(dir, "trace-transfer.txt"), "utf8").includes(`state=kept host=ao path=${kept} bytes=`));
});

test("full traces: a check that still runs at the time limit writes its traces when it is stopped", () => {
  const f = fixture(true);
  const { args, env } = splitRun(f, null, "passed");
  // Once the check has been probed, 200 s of the lease are left: less than the wait needs, enough for the rest.
  writeFileSync(join(f.cwd, "clock.cjs"), `
    if (process.argv[2] === "limit" && require("node:fs").existsSync(process.env.HOME + "/near-end")) {
      const now = process.argv[4] * 1000 - 200000;
      Date.now = () => now;
    }
  `);
  const run = f.ci(args, { ...env, TRACE_MODE: "running", NODE_OPTIONS: "--require=" + join(f.cwd, "clock.cjs") });
  const log = run.stdout + run.stderr;
  assert.equal(run.status, 124, log);
  const dir = join(f.cwd, f.shell("echo artifacts/ci/*/sonder-ci-*/").stdout.trim());
  const kept = join(f.cwd, "remote/ci-traces-kept/sonder-ci-fake-1");
  assert.match(f.calls(), / -- has_report [^]*systemctl --user stop/);
  assert.ok(!existsSync(join(f.cwd, "remote/sonder-ci-fake")), "the run directory itself is gone");
  assert.equal(readFileSync(join(kept, "test-results/one/trace.zip"), "utf8"), "trace\n");
  assert.ok(readFileSync(join(dir, "trace-transfer.txt"), "utf8").includes(`state=kept host=ao path=${kept} bytes=`));
});

test("full traces: a clean-up that does not finish never says the traces were deleted, and says so once", () => {
  const f = fixture(true);
  const { args, env } = splitRun(f, null, "passed");
  f.ci(args, { ...env, TRACE_MODE: "fail", STORE: "blocked", CLEANUP: "stuck" });
  const dir = join(f.cwd, f.shell("echo artifacts/ci/*/sonder-ci-*/").stdout.trim());
  const note = readFileSync(join(dir, "trace-transfer.txt"), "utf8");
  assert.ok(existsSync(join(f.cwd, "remote/sonder-ci-fake")));
  assert.doesNotMatch(note, /state=lost/);
  assert.equal(note.match(/state=unconfirmed/g)?.length, 1, note);
});

test("full traces: when only a part can be set aside, both places are noted", () => {
  const f = fixture(true);
  const { args, env } = splitRun(f, null, "passed");
  const run = f.ci(args, { ...env, TRACE_MODE: "fail", STORE: "split" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const dir = join(f.cwd, f.shell("echo artifacts/ci/*/sonder-ci-*/").stdout.trim());
  const note = readFileSync(join(dir, "trace-transfer.txt"), "utf8");
  assert.match(note, /state=not_copied host=ao path=\S+\/traces-aside bytes=\d+ reason="could not be moved/);
  assert.match(note, /state=kept host=ao path=\S+\/ci-traces-kept\/sonder-ci-fake-1 bytes=/);
});

test("kept traces are bounded by age and total size, and nothing else is deleted", () => {
  const f = fixture(true);
  const { args, env } = splitRun(f, null, "passed");
  const made = f.shell(`cd "$HOME" && mkdir -p remote/ci-traces-kept/{sonder-ci-old-1,sonder-ci-big-1,sonder-ci-new-1,mine} &&
    head -c 1500000 /dev/urandom | tee remote/ci-traces-kept/sonder-ci-big-1/t remote/ci-traces-kept/sonder-ci-new-1/t >/dev/null &&
    touch -d "8 days ago" remote/ci-traces-kept/{sonder-ci-old-1,mine} && touch -d "2 hours ago" remote/ci-traces-kept/sonder-ci-big-1 &&
    touch -d "1 hour ago" remote/ci-traces-kept/sonder-ci-new-1`);
  assert.equal(made.status, 0, made.stderr);
  const run = f.ci(args, { ...env, TRACE_MODE: "fail", SONDER_CI_TRACE_KEEP_MIB: "2" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(readdirSync(join(f.cwd, "remote/ci-traces-kept")).sort(), ["mine", "sonder-ci-fake-1", "sonder-ci-new-1"]);
});

test("the caller's shell level survives into the runner, so ~/.bashrc is not read again", () => {
  const f = fixture();
  assert.equal(f.shell("echo 'touch \"$HOME/bashrc-read\"' >.bashrc").status, 0);
  for (const args of [["HEAD"], ["--level", "full", "HEAD"]]) {
    assert.equal(f.ci(args, { ANDROID: "1", BUSY: "1", SHLVL: "10" }).status, 75);
  }
  const levels = readFileSync(join(f.cwd, "levels"), "utf8").match(/shlvl=(\d+)/g).map(level => Number(level.slice(6)));
  assert.equal(levels.length, 2);
  assert.ok(levels.every(level => level >= 10), levels.join());
  assert.ok(!existsSync(join(f.cwd, "bashrc-read")));
});

test("full refuses an impossible plan or exhausted deadline before contacting fleet", () => {
  const f = fixture(true);
  for (const env of [
    { ESTIMATE_SECONDS: "14000" },
    { SONDER_FULL_DEADLINE_MS: "1" },
    { SONDER_CI_MAX_WAIT: "10" },
    { ESTIMATE_SECONDS: "7333", SONDER_FULL_DEADLINE_MS: String(Number(process.hrtime.bigint() / 1000000n) + 11700000) },
  ]) {
    const result = f.ci(["--level", "full", "HEAD"], env);
    assert.ok([2, 75].includes(result.status), result.stdout + result.stderr);
  }
  assert.equal(f.shell("test ! -e calls").status, 0);
});

// Run the real check-local and dispatcher through the nightly decision.
// The fake transport corrupts only the transferred retry, after the remote
// process has already classified a passing retry. No issue command runs.
for (const mode of ["clean-retry", "failed-again", "missing", "extra", "wrong-id", "wrong-outcome",
  "wrong-gate", "lost-probe", "unsafe-counters", "second-timeout", "term-checkpoint",
  "retry-timeout", "retry-killed", "retry-silent", "no-lease-time", "unnamed-describe", "traces-stuck",
  "retry-stopped", "not-run", "not-run-skipped", "not-run-again", "not-run-exit-0", "group-kill", "outside-error", "outside-error-short", "unit-no-probe",
  "near-report", "near-log", "near-native", "build-failure", "unit-no-browser", "release-unsafe"]) {
  test("full dispatch and issue decision: " + mode, () => {
    const f = fixture(true, true);
    const checkpoint = ["second-timeout", "term-checkpoint"].includes(mode);
    const run = f.ci(["--level", "full", "HEAD"], { MODE: mode, ESTIMATE_SECONDS: checkpoint ? "7333" : "100",
      ...(mode === "no-lease-time" ? { SONDER_WEB_UNTIL: String(Math.floor(Date.now() / 1000) + 100) } : {}) });
    const dir = f.shell('echo artifacts/ci/*/sonder-ci-*/').stdout.trim();
    const log = run.stdout + run.stderr;
    const decision = () => {
      const result = f.shell("node runtime.mjs decision " + dir + " " + run.status);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    if (mode.startsWith("near-")) {
      assert.equal(run.status, 4, log);
      assert.match(f.calls(), /systemctl --user stop/);
      assert.match(f.calls(), mode === "near-native" ? /ssh .*lisa .*systemd-run/ : /scp .*check.log/);
      assert.match(f.calls(), mode === "near-native" ? /fleet release b{32}/ : /fleet release a{32}/);
      assert.equal(decision().result, "incomplete");
      return;
    }
    const report = JSON.parse(readFileSync(join(f.cwd, dir, "report.json")));
    if (["build-failure", "unit-no-browser", "release-unsafe"].includes(mode)) {
      const release = mode === "release-unsafe";
      assert.equal(run.status, release ? 4 : 1, log);
      assert.equal(report.failedStage, release ? null : mode === "build-failure" ? "build" : "unit", log);
      assert.equal(report.browserComplete, false);
      assert.equal(report.androidComplete, false);
      if (release) assert.match(f.calls(), /fleet release b{32}/);
      else assert.doesNotMatch(f.calls(), /fleet reserve .*sonder-native-/);
      assert.equal(decision().result, "incomplete");
      assert.deepEqual(decision().failures, []);
      return;
    }
    // Why the one rerun gave no answer. The failure of the full run stands then, and nothing else stops.
    const reason = {
      "retry-killed": "the rerun was ended by SIGTERM",
      "retry-silent": "the rerun wrote no result",
      "no-lease-time": "no time was left in the lease for this rerun",
      "retry-stopped": /^the rerun was stopped after \d s without a result$/,
    }[mode];
    const clean = ["clean-retry", "unnamed-describe", "traces-stuck", "not-run", "not-run-skipped", "not-run-exit-0"].includes(mode);
    // Failures that no rerun is about.
    const other = ["outside-error", "unit-no-probe", "lost-probe", "unsafe-counters", "group-kill"].includes(mode);
    const valid = clean || other || !!reason || ["failed-again", "retry-timeout", "not-run-again"].includes(mode);
    const unsafe = mode === "outside-error-short";
    assert.equal(run.status, clean ? 0 : unsafe ? 4 : 1, log);
    if (checkpoint) {
      assert.equal(report.webError, mode === "term-checkpoint" ? "interrupted" : "host_admission_timeout");
      assert.equal(report.failedStage, "browser");
      assert.doesNotMatch(f.calls().split("fleet release " + "a".repeat(32)).at(-1), /ssh |scp /);
    }
    if (unsafe) assert.equal(report.failedStage, null);
    assert.equal(report.browserComplete, valid, log);
    assert.equal(report.androidComplete, valid, log);
    // Each lease shows its release in order, also one that only the EXIT trap gives back.
    if (!checkpoint) {
      const steps = log.split("\n").filter(line => /^(\[ci-ssh\] transfer batch=|released host=)/.test(line));
      assert.deepEqual(steps, [`[ci-ssh] transfer batch=1 lease=${"a".repeat(32)} report_and_log_exit=0`,
        `released host=ao id=${"a".repeat(32)}`, ...(valid ? [`released host=lisa id=${"b".repeat(32)}`] : [])], log);
    }
    if (other) {
      const { failures, result } = decision();
      assert.equal(result, "failed");
      const [stage, title, message] = {
        "outside-error": ["browser", "the full check failed in stage browser", /Worker teardown timeout/],
        "unit-no-probe": ["unit", "the full check failed in stage unit", /did not succeed: cpu$/],
        "lost-probe": ["unit", "the full check failed in stage unit", /did not succeed: cpu$/],
        "group-kill": ["limits", "the full check reached its memory or task limit", /web-lease-1.log memory.events.oom_group_kill=1/],
        "unsafe-counters": ["limits", "the full check reached its memory or task limit", /web-lease-1.log memory.events.oom=1/],
      }[mode];
      assert.equal(report.failedStage, stage);
      // After a failed unit stage nothing is rerun, so the browser's failure is filed too.
      assert.deepEqual(failures.map(f => f.title), stage === "unit" ? ["first", title] : [title]);
      assert.match(failures.at(-1).message, message);
      return;
    }
    if (mode === "traces-stuck") assert.ok(report.artifactError);
    const issues = decision();
    if (valid) {
      assert.equal(issues.result, clean ? "passed_with_flaky" : "failed", JSON.stringify(issues));
      assert.equal(issues.failures.length, clean ? 0 : 1);
      const [record] = report.browserReruns.tests;
      assert.equal(record.outcome, reason ? "incomplete" : clean || mode === "not-run-again" ? "passed_alone" : "failed_again");
      if (mode.startsWith("not-run")) {
        // The test after the failed hook is a failure of its own until it has run.
        assert.deepEqual(report.browserReruns.tests.map(t => [t.title, t.outcome]),
          [...(mode === "not-run-exit-0" ? [] : [["first", "passed_alone"]]), ["second", { "not-run-exit-0": "passed_alone", "not-run": "passed_alone", "not-run-skipped": "skipped_alone" }[mode] ?? "failed_again"]]);
        assert.deepEqual(report.browserFailures.flaky.map(t => [t.title, !!t.neverRan]),
          [...(mode === "not-run-exit-0" ? [] : [["first", false]]), ...(clean ? [["second", true]] : [])]);
        if (!clean) assert.equal(report.browserFailures.new[0].neverRan, true);
      }
      if (reason) {
        if (reason instanceof RegExp) assert.match(record.reason, reason);
        else assert.equal(record.reason, reason);
        // The stopped one leaves nothing behind that holds the next one up.
        if (mode === "retry-stopped") assert.equal(report.browserReruns.tests[1].outcome, "passed_alone");
        assert.equal(report.browserFailures.new[0].rerunError, record.reason);
        assert.ok(log.includes("No answer from the rerun of firefox tests/e2e/1.spec.ts › first: " + record.reason), log);
        // Without its reason the record is no longer evidence.
        for (const name of ["verified-web.json", "report.json", "check-report.json"]) {
          const file = join(f.cwd, dir, name);
          const copy = JSON.parse(readFileSync(file, "utf8"));
          copy.browserReruns.tests[0].reason = "";
          writeFileSync(file, JSON.stringify(copy));
        }
        assert.equal(decision().result, "incomplete");
        return;
      }
      if (mode === "failed-again") {
        for (const name of ["playwright-batch-1.json", "android.json", "android.log", "web-lease-1.log"]) {
          const file = join(f.cwd, dir, name);
          const original = readFileSync(file, "utf8");
          unlinkSync(file);
          assert.equal(decision().result, "incomplete", name);
          const changed = name.endsWith(".log") ? original.replace("swap.peak=0", "swap.peak=1") :
            name === "android.json" ? original.replace('"failures":0', '"failures":1').replace('"exitCode":0', '"exitCode":1') :
            original.replace('"title":"first"', '"title":"other"');
          assert.notEqual(original, changed);
          writeFileSync(file, changed);
          assert.deepEqual(decision().failures, [], name);
          writeFileSync(file, original);
        }
      }
      // Even with an intact native receipt the nightly must recheck the files.
      writeFileSync(join(f.cwd, dir, "playwright-rerun-1.json"), "{}");
    } else {
      assert.doesNotMatch(f.calls(), /fleet reserve .*sonder-native-/);
      if (!unsafe) {
        if (!checkpoint) assert.equal(report.webResult, "failed");
        assert.equal(report.browserFailures.new.length, 1);
        assert.deepEqual(report.browserFailures.flaky, []);
      }
    }
    assert.equal(decision().result, "incomplete");
    assert.deepEqual(decision().failures, []);
  });
}

test("a signal during a release acts after it, and the lease is released once", () => {
  const f = fixture();
  const run = f.shell(`source scripts/lib/fleet.sh; source scripts/lib/full-run.sh
    WEB_COUNT=1 FLEET_HOST=ao FLEET_ID=one FULL_ACTIVE=one FLEET_IN_USE=0
    on_signal() { echo "signal $1"; exit "$1"; }
    fleet_cli() { echo "$*" >&2; kill -TERM $$; }
    trap fleet_finish EXIT
    full_release; echo "not reached"`);
  assert.equal(run.status, 143, run.stderr);
  assert.equal(run.stdout, "released host=ao id=one\nsignal 143\n");
  assert.equal(run.stderr, "release one\n");
});

test("the start script passes the cores and the time of the wait, and the check uses them", () => {
  const f = fixture(true, true);
  const run = f.ci(["--level", "full", "HEAD"], { MODE: "clean-retry", ESTIMATE_SECONDS: "100" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const start = f.calls().split("\n").find(line => / -- start /.test(line));
  assert.match(start, /--setenv=SONDER_PIN_CORES=6\b/);
  const seconds = Number(start.match(/--setenv=SONDER_WEB_SECONDS=(\d+)/)[1]);
  assert.ok(seconds > 4000 && seconds < 5100, String(seconds));

  const script = readFileSync(new URL("../scripts/ci-ssh.sh", import.meta.url), "utf8");
  const inner = script.split("setsid nohup \"${prefix[@]}\" bash -c '\n")[1].split("\n' _ \"$sha\"")[0];
  const dir = tempDir("sonder-pin-launch-");
  mkdirSync(join(dir, "checkout/scripts/lib"), { recursive: true });
  writeFileSync(join(dir, "checkout/scripts/lib/fleet.sh"), 'fleet_pin() { echo "pin $1"; }; fleet_metrics() { :; }\n');
  writeFileSync(join(dir, "checkout/scripts/setup-fleet-python.sh"), "");
  writeFileSync(join(dir, "npm"), '#!/bin/bash\necho "check left=$((SONDER_WEB_UNTIL - $(date +%s)))"\n', { mode: 0o755 });
  const check = spawnSync("bash", ["-c", inner, "_", "sha", join(dir, "report"), join(dir, "check.exit"), "known", "", "",
    join(dir, "python/bin/python3"), "", "", "full"], { cwd: join(dir, "checkout"), encoding: "utf8",
    env: { PATH: dir + ":" + process.env.PATH, SONDER_PIN_CORES: "6", SONDER_WEB_SECONDS: "500" } });
  assert.match(check.stdout, /^pin 6\n(.*\n)*check left=(500|49\d)$/m, check.stdout + check.stderr);
  assert.equal(readFileSync(join(dir, "check.exit"), "utf8"), "0\n");
});

test("detached web launcher forwards only a nonempty remote Firefox pulse server in each batch", () => {
  const script = readFileSync(new URL("../scripts/ci-ssh.sh", import.meta.url), "utf8");
  const body = script.split("remote_bash start ")[1].split("<<'REMOTE'\n")[1].split("\nREMOTE\n")[0];
  const dir = tempDir("sonder-firefox-launch-");
  mkdirSync(join(dir, "checkout"));
  for (const batch of ["1/2", "2/2"]) for (const value of [undefined, "", "unix:/remote pulse/$socket"]) {
    const env = { PATH: process.env.PATH };
    // Some hosts set the real socket during shell startup.
    if (value !== undefined) env.FIXTURE_SERVER = value;
    const setup = value === undefined ? "unset PLAYWRIGHT_FIREFOX_PULSE_SERVER" : "export PLAYWRIGHT_FIREFOX_PULSE_SERVER=$FIXTURE_SERVER";
    const run = spawnSync("bash", ["--norc", "-c", setup + '\nsetsid() { printf "%s\\n" "$@"; }\n' + body + "\nwait",
      "_", "start", dir, "sha", "known", "", "", "", "", "", "full", "systemd-run --setenv=SONDER_WEB_BATCH=" + batch],
    { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const args = readFileSync(join(dir, "check.log"), "utf8").split("\n");
    assert.ok(args.includes("--setenv=SONDER_WEB_BATCH=" + batch));
    assert.deepEqual(args.filter(arg => arg.startsWith("--setenv=PLAYWRIGHT_FIREFOX_PULSE_SERVER=")),
      value ? ["--setenv=PLAYWRIGHT_FIREFOX_PULSE_SERVER=" + value] : []);
  }
});
