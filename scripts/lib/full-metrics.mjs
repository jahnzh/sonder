// The counters a full run's service prints before systemd collects its cgroup.
import fs from "node:fs";
import { join } from "node:path";

// Memory refused or a process killed, and tasks refused. The limits held, so
// the results stand, but the run cannot pass on them.
const EVENTS = ["memory.events.oom", "memory.events.oom_kill", "memory.events.oom_group_kill", "pids.events.max"];

function counters(log) {
  const line = log.trim().split("\n").findLast(s => s.startsWith("host="));
  return Object.fromEntries((line ?? "").split(" ").map(pair => pair.split("=")));
}

// The right host, lease and enforced limits, with every counter there.
export function checkMetrics(log, host, binding) {
  const web = host === "ao";
  const fields = counters(log);
  if (!(log.split("\n").includes(binding) && (fields.host?.toLowerCase() === host || (web && fields.host === "Jahn-Ubuntu")) &&
    log.includes(web ? "cpu.max=500000 100000" : "cpu.max=100000 100000") &&
    fields.arch === (web ? "aarch64" : "x86_64") &&
    Number(fields["memory.max"]) === (web ? 6144 : 2048) * 1048576 &&
    fields["pids.max"] === (web ? "1536" : "768") && Number(fields["memory.peak"]) > 0 && Number(fields["pids.peak"]) > 0 &&
    ["memory.swap.max", "memory.swap.peak"].every(key => fields[key] === "0") &&
    EVENTS.every(key => /^\d+$/.test(fields[key])))) {
    throw new Error("Incomplete full check: missing or unsafe " + host + " counters");
  }
}

// Every limit a job of this run reached, as "web-lease-1.log memory.events.oom=2".
export function limitEvents(dir, batches) {
  const files = [...Array.from({ length: batches }, (_, i) => `web-lease-${i + 1}.log`), "android.log"];
  return files.flatMap(name => {
    if (!fs.existsSync(join(dir, name))) return [];
    const fields = counters(fs.readFileSync(join(dir, name), "utf8"));
    return EVENTS.filter(key => Number(fields[key]) > 0).map(key => `${name} ${key}=${fields[key]}`);
  });
}
