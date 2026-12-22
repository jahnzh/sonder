import assert from "node:assert/strict";
import test from "node:test";
import { budget, planWeb } from "../scripts/lib/full-budget.mjs";

test("full waits reserve every remaining job, scheduler overhead and reporting", () => {
  const windows = [5100, 5100, 900];
  const cost = 11700 * 1000;
  const options = { now: 0 };
  assert.throws(() => budget(cost + 999, windows, options));
  assert.equal(budget(cost + 1000, windows, options), 1);
  assert.equal(budget(cost + 1800000, windows, options), 1800);
  assert.equal(budget(14400000, windows, { ...options, cap: 7200 }), 1800);
  assert.equal(budget(14400000, windows, { ...options, cap: 5 }), 5);
  assert.throws(() => budget(14400001, windows, options));
  assert.throws(() => budget(cost + 1000, windows, { ...options, cap: 0 }));
  assert.throws(() => budget(cost + 1000, windows, { ...options, cap: 1.1 }));
  assert.throws(() => budget(14400000, [7100], options));
});

test("a delayed grant must still fit both deadlines after verify", () => {
  const windows = [5100, 900];
  const options = { now: 0, end: 5070, epoch: 0 };
  assert.equal(budget(6480000, windows, options), 0);
  assert.throws(() => budget(6479999, windows, options));
  assert.throws(() => budget(6480000, windows, { ...options, epoch: 1 }));
  assert.throws(() => budget(1260000, [900], { ...options, end: 869 }));
});

test("the measured suite fits two windows and impossible estimates fail closed", () => {
  assert.equal(planWeb(7333).count, 2);
  assert.equal(planWeb(100).count, 1);
  for (const seconds of [0, NaN, 15000]) assert.throws(() => planWeb(seconds));
});

test("the adapter clock examples agree with the runner", async () => {
  const { default: fixture } = await import("./fixtures/full-fleet.json", { with: { type: "json" } });
  for (const { nowMs: now, windows, cap, wait } of fixture.admission) {
    const compute = () => budget(fixture.deadlineMs, windows, { now, cap });
    if (wait === null) assert.throws(compute);
    else assert.equal(compute(), wait);
  }
});

test("transfers consume one shrinking window and leave later windows intact", async () => {
  const { jobDeadline, operationLimit } = await import("../scripts/lib/full-budget.mjs");
  const until = jobDeadline(11700000, [5100, 5100, 900], 5200, 0, 0);
  assert.equal(until, 5100000);
  // A delayed wall clock cannot enlarge the window. The report and log
  // must each leave their own reserves even at the end of polling.
  assert.equal(operationLimit(until, 5200, 115, 600, 4890000, 4800000), 92);
  assert.equal(operationLimit(until, 5200, 85, 600, 4982000, 4900000), 30);
  assert.throws(() => operationLimit(until, 5200, 85, 600, 5012000, 4900000));
  assert.throws(() => operationLimit(until, 5200, 85, 600, 0, 5112000));
  assert.equal(jobDeadline(1300000, [900], 885, 0, 0), 885000);
  assert.equal(operationLimit(885000, 885, 85, 900, 0, 0), 797);
});
