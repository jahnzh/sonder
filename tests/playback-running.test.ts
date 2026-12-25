// The book counts as playing when its time moves on after a seek, even if the browser never says `playing` (WebKit).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runStep, watchRun, type RunRead, type RunWatch } from "../src/playback-running";

const read = (currentTime: number, over: Partial<RunRead> = {}): RunRead =>
  ({ paused: false, ended: false, moving: false, currentTime, ...over });
/** The indexes of the reads at which the book is found to be playing. */
function found(reads: RunRead[], watch: RunWatch = watchRun()): number[] {
  const at: number[] = [];
  reads.forEach((one, index) => {
    const step = runStep(watch, one);
    watch = step.watch;
    if (step.running) at.push(index);
  });
  return at;
}

test("time that moves on after the seek landed is playing, and is found once", () => {
  assert.deepEqual(found([read(156, { moving: true }), read(156), read(156.25), read(156.5), read(156.75), read(157)]), [3]);
});

test("the time update of the seek itself is not playing", () => {
  assert.deepEqual(found([read(156)]), []);
  // Read at the old place, then at the new one: one move, however far.
  assert.deepEqual(found([read(10), read(156)]), []);
  assert.deepEqual(found([read(10), read(156), read(156), read(156)]), []);
});

test("time that stands still, or gets only a little further, is still buffering", () => {
  assert.deepEqual(found([read(156), read(156), read(156), read(156)]), []);
  assert.deepEqual(found([read(156), read(156.1), read(156.2), read(156.2), read(156.2)]), []);
});

test("a pause, an end or a new seek starts the count again", () => {
  for (const over of [{ paused: true }, { ended: true }, { moving: true }])
    assert.deepEqual(found([read(156), read(156.3), read(156.4, over), read(156.6), read(156.9)]), [], JSON.stringify(over));
  assert.deepEqual(found([read(156), read(156.4), read(20), read(20.3)]), [], "a jump back");
});

test("nothing is found while paused, and nothing while nothing is looked for", () => {
  assert.deepEqual(found([1, 2, 3, 4].map((at) => read(at, { paused: true }))), []);
  assert.deepEqual(found([1, 2, 3, 4].map((at) => read(at)), null), []);
  assert.deepEqual(found([read(Number.NaN), read(1), read(1.3)]), []);
});
