import test from "node:test";
import assert from "node:assert/strict";
import { DOUBLE_TAP_MS, DOUBLE_TAP_REACH, EDGE, readTap, type Tap } from "../src/reader-taps";

// The reader's taps on the text band (#932, ADR 0019 amended 2026-12-01): in pages mode a tap on the outer 15% of the
// band turns the page at once; a second tap close by and soon after the first, in the middle band (pages) or anywhere
// (scroll), is Listen from here. A single tap in the middle does nothing, so nothing waits to tell the two apart.
const at = (fraction: number, time: number, x = fraction * 400, y = 300): Tap => ({ x, y, time, fraction });

test("pages mode: a tap on the outer 15% turns the page at once, without waiting for a second tap", () => {
  assert.equal(EDGE, 0.15);
  assert.deepEqual(readTap(null, at(0.05, 0), "pages"), { action: "previous", pending: null });
  assert.deepEqual(readTap(null, at(0.14, 0), "pages"), { action: "previous", pending: null });
  assert.deepEqual(readTap(null, at(0.86, 0), "pages"), { action: "next", pending: null });
  assert.deepEqual(readTap(null, at(0.99, 0), "pages"), { action: "next", pending: null });
});

test("pages mode: a single tap in the middle 70% does nothing (it no longer shows the controls)", () => {
  for (const fraction of [0.15, 0.3, 0.5, 0.7, 0.85]) {
    const tap = at(fraction, 1000);
    assert.deepEqual(readTap(null, tap, "pages"), { action: null, pending: tap }, `fraction ${fraction}`);
  }
});

test("pages mode: a double tap in the middle 70% is Listen from here", () => {
  const first = readTap(null, at(0.5, 1000), "pages");
  assert.deepEqual(readTap(first.pending, at(0.51, 1000 + DOUBLE_TAP_MS), "pages"), { action: "listen", pending: null });
});

test("pages mode: two quick taps on an edge turn two pages, never Listen from here", () => {
  let pending: Tap | null = null;
  const actions = [];
  for (const time of [0, 120]) {
    const read = readTap(pending, at(0.92, time), "pages");
    actions.push(read.action);
    pending = read.pending;
  }
  assert.deepEqual(actions, ["next", "next"]);
  pending = null;
  for (const time of [0, 120]) pending = readTap(pending, at(0.08, time), "pages").pending;
  assert.equal(pending, null);
});

test("pages mode: a tap in the middle then one on an edge turns the page; an edge tap then a middle tap waits again", () => {
  const middle = readTap(null, at(0.5, 0), "pages");
  assert.deepEqual(readTap(middle.pending, at(0.9, 100), "pages"), { action: "next", pending: null });
  const edge = readTap(null, at(0.9, 0), "pages");
  const after = at(0.5, 100);
  assert.deepEqual(readTap(edge.pending, after, "pages"), { action: null, pending: after });
});

test("scroll mode: a tap anywhere, edges included, waits for a second; the double tap is Listen from here", () => {
  for (const fraction of [0.02, 0.5, 0.98]) {
    const first = at(fraction, 0);
    assert.deepEqual(readTap(null, first, "scroll"), { action: null, pending: first });
    assert.deepEqual(readTap(first, at(fraction, 200), "scroll"), { action: "listen", pending: null }, `fraction ${fraction}`);
  }
});

test("a second tap too late or too far away is a new first tap", () => {
  const first = at(0.5, 0);
  const late = at(0.5, DOUBLE_TAP_MS + 1);
  assert.deepEqual(readTap(first, late, "scroll"), { action: null, pending: late });
  const far = { ...at(0.5, 100), y: first.y + DOUBLE_TAP_REACH + 1 };
  assert.deepEqual(readTap(first, far, "scroll"), { action: null, pending: far });
  // A clock that went back (two pointers' events out of order) is not a double tap either.
  const earlier = at(0.5, -10);
  assert.deepEqual(readTap(first, earlier, "scroll"), { action: null, pending: earlier });
});

test("a third quick tap starts over: a double tap listens once", () => {
  let pending: Tap | null = null;
  const actions = [];
  for (const time of [0, 100, 200]) {
    const read = readTap(pending, at(0.5, time), "pages");
    actions.push(read.action);
    pending = read.pending;
  }
  assert.deepEqual(actions, [null, "listen", null]);
});
