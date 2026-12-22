// Linux CLOCK_MONOTONIC, in milliseconds. The service launcher supplies its
// original deadline so launcher and queue time cannot restart the clock.
const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
const serviceMs = 14400000;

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
  const deadline = Number(process.env.SONDER_FULL_DEADLINE_MS ?? nowMs() + serviceMs);
  if (action === "plan") {
    const { count, browser, longest } = planWeb(Number(args[0]));
    console.error("full longest estimated job including margin=" + longest + "s");
    console.log(count, 3, browser, 5100);
  } else if (action === "start") {
    budget(deadline, [900]);
    console.log(deadline, Math.floor((deadline - nowMs()) / 1000) - 120);
  } else {
    const end = action === "verify" ? Number(args.shift()) : undefined;
    console.log(budget(deadline, args.map(Number), { cap: Number(process.env.SONDER_CI_QUEUE_TIMEOUT ?? 1800), end }));
  }
}
