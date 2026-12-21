import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./temp-dir.ts";

function fixture() {
  const cwd = tempDir("sonder-fleet-");
  mkdirSync(join(cwd, "scripts/lib"), { recursive: true });
  for (const name of ["ci-run.sh", "ci-ssh.sh", "ci-hosts.json", "ci-dispatch.mjs", "lib/ci-disk.sh", "lib/ci-history.sh", "lib/fleet.sh", "lib/ci-native.sh"]) {
    copyFileSync(new URL("../scripts/" + name, import.meta.url), join(cwd, "scripts", name));
  }
  writeFileSync(join(cwd, "scripts/ci-targets.mjs"), `
    const android = process.env.ANDROID === "1";
    console.log(JSON.stringify({ targets: android ? ["web", "android"] : ["web"], skipped: android ? [] : ["android"] }));
  `);
  const env = { PATH: cwd + ":" + process.env.PATH, HOME: cwd, SONDER_CI_POST_STATUS: "0", SONDER_CI_DISK_MAX_PERCENT: "100" };
  const run = (command, args, extra = {}) => spawnSync(command, args, { cwd, encoding: "utf8", env: { ...env, ...extra } });
  const stub = (name, body) => writeFileSync(join(cwd, name), '#!/bin/bash\necho "' + name + ' $*" >>calls\n' + body, { mode: 0o755 });
  stub("fleet", `case "$1" in
    reserve)
      [[ -z $BUSY ]] || exit 75
      echo '{"host":"ao","arch":"aarch64","exclusive":false,"label":"manual:'"$3"'","id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","cpu":3,"mib":3584,"end":4102444800}' ;;
    verify|release|status) exit 0 ;;
    *) exit 2 ;;
  esac`);
  writeFileSync(join(cwd, "hostname"), "#!/bin/sh\necho andi\n", { mode: 0o755 });
  stub("ssh", "exit 255");
  stub("npm", "exit 1");
  for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "fixture"]]) {
    assert.equal(run("git", args).status, 0);
  }
  return {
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

test("Android requires lisa, splitting the default land check and keeping pinned and full runs on lisa", () => {
  const f = fixture();
  const pinned = f.ci(["HEAD"], { ANDROID: "1", SONDER_CI_HOSTS: "ao" });
  assert.equal(pinned.status, 2);
  assert.match(pinned.stderr, /Android checks require lisa/);
  for (const args of [["HEAD"], ["--level", "full", "HEAD"]]) {
    assert.equal(f.ci(args, { ANDROID: "1", BUSY: "1" }).status, 75);
  }
  assert.match(f.calls(), /^fleet reserve .*--host ao --arch aarch64 --cpu 3 --mib 3584 /);
  assert.match(f.calls(), /\nfleet reserve .*--host lisa --arch x86_64 --cpu 3 --mib 3584 --exclusive .*\n$/);
});

test("the check service enforces its allocation and stops before expiry", () => {
  const f = fixture();
  const command = f.shell("source scripts/lib/fleet.sh && fleet_reserve check ao 3 3584 7100 && fleet_command detached");
  assert.equal(command.status, 0, command.stderr);
  assert.match(command.stdout, /--unit=fleet-a{32}\.service .*KillMode=control-group -p CPUQuota=300% -p MemoryMax=3584M -p MemorySwapMax=0/);
  assert.equal(f.shell("source scripts/lib/fleet.sh && FLEET_END=$(($(date +%s)+30)) fleet_command detached").stdout, "false\n");
});
