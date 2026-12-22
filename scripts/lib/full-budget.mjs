// Linux CLOCK_MONOTONIC, in milliseconds. The service launcher supplies its
// original deadline so launcher and queue time cannot restart the clock.
const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
const serviceMs = 14400000;

// The tracked service execs Node directly. Include module loading and startup
// in the launcher's window, and never replace an adapter-supplied deadline.
export function serviceDeadline(inherited = process.env.SONDER_FULL_DEADLINE_MS) {
  const deadline = inherited === undefined ? nowMs() - Math.ceil(process.uptime() * 1000) + serviceMs : Number(inherited);
  budget(deadline, [900]);
  return deadline;
}

export function budget(deadline, windows, { now = nowMs(), cap = 1800, end, epoch = Date.now() } = {}) {
  if (!Number.isSafeInteger(deadline) || deadline > now + serviceMs ||
      !Number.isSafeInteger(cap) || cap < 1 || !windows.length ||
      windows.some(seconds => !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 5100)) {
    throw new Error("Invalid full budget");
  }
  // Every admission needs scheduler, process and release time outside its
  // reservation. Reserve another four minutes for final cleanup/reporting.
  const seconds = Math.floor((deadline - now) / 1000);
  const slack = seconds - windows.reduce((sum, window) => sum + window + 120, 240);
  if (end !== undefined) {
    if (slack < 0 || !Number.isSafeInteger(end) || end - epoch / 1000 < windows[0] - 30)
      throw new Error("Insufficient time after fleet verification");
  } else if (slack < 1) throw new Error("No queue time left for full check");
  return Math.min(slack, cap, 1800);
}

// Freeze the current window in monotonic time. A later wall-clock change
// may shorten the usable lease, but cannot extend it or consume later jobs.
export function jobDeadline(deadline, windows, end, now = nowMs(), epoch = Date.now()) {
  const future = windows.slice(1).reduce((total, seconds) => total + seconds + 120, 360);
  return Math.min(deadline - future * 1000, now + windows[0] * 1000, now + end * 1000 - epoch);
}

export function operationLimit(until, end, reserve, cap, now = nowMs(), epoch = Date.now()) {
  // Leave another three seconds for timeout's kill grace and process startup.
  const remaining = Math.floor(Math.min(until - now, end * 1000 - epoch) / 1000);
  const seconds = Math.min(remaining - reserve - 3, Math.floor(cap));
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error("Full lease operation out of time");
  return seconds;
}

// Three browser shards on five CPUs. Scale the old two-shard estimate by
// measured throughput. On ao (1cbb48c3) 150 of 1901 cases across all three
// engines took 460s. 460 * 1901 / 150 / 7333 = 0.795 of the old forecast.
// Keep 15% browser margin and 250s for transfers, teardown and cleanup.
export function planWeb(estimate) {
  if (!Number.isSafeInteger(estimate) || estimate <= 0) throw new Error("Missing full estimate");
  for (const count of [1, 2]) {
    const browser = Math.ceil(estimate * 0.8 / count);
    const setup = 1200; // observed 864s unit, plus Python, install, build and listing
    const retries = 900; // 12 isolated reruns including server starts and merge
    const longest = Math.ceil(browser * 1.15) + setup + (count === 1 ? retries : 0) + 250;
    if (longest < 5000) return { count, browser, longest };
  }
  throw new Error("No full plan fits the web and service budgets");
}

if (import.meta.main) {
  const [, , action, ...args] = process.argv;
  const deadline = action === "start" ? serviceDeadline() : Number(process.env.SONDER_FULL_DEADLINE_MS);
  if (action === "plan") {
    const { count, browser, longest } = planWeb(Number(args[0]));
    console.error("full longest estimated job including margin=" + longest + "s");
    console.log(count, 3, browser, 5100);
  } else if (action === "start") {
    console.log(deadline, Math.floor((deadline - nowMs()) / 1000) - 120);
  } else if (action === "limit") {
    console.log(operationLimit(...args.map(Number)));
  } else {
    const end = action === "verify" ? Number(args.shift()) : undefined;
    const windows = args.map(Number);
    const wait = budget(deadline, windows, { cap: Number(process.env.SONDER_CI_QUEUE_TIMEOUT ?? 1800), end });
    console.log(end === undefined ? wait : jobDeadline(deadline, windows, end));
  }
}
