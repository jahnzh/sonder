import { test } from "node:test";
import assert from "node:assert/strict";
import { chapterStop, formatSleep, SLEEP_CHOICES, sleepShown } from "../src/sleep-timer";

test("the timer shows the remaining minutes rounded up, Off or End of chapter", () => {
  assert.deepEqual(SLEEP_CHOICES, [5, 15, 30, 45, 60]);
  for (const seconds of [null, -1, NaN, Infinity, 0]) assert.equal(formatSleep(sleepShown(seconds)), "Off");
  assert.equal(formatSleep(sleepShown(1)), "1 min");
  assert.equal(formatSleep(sleepShown(14 * 60 + 1)), "15 min");
  assert.equal(formatSleep(sleepShown(14 * 60)), "14 min");
  assert.equal(formatSleep(sleepShown("chapter")), "End of chapter");
});

test("a chapter timer follows the chapter at the new place after a seek", () => {
  const chapters = [{ title: "A", start: 3 }, { title: "B", start: 10.5 }, { title: "C", start: 20 }];
  const track = { chapters, duration: 30 };
  assert.equal(chapterStop(track, 0), 10.5);
  assert.equal(chapterStop(track, 10.49), 10.5);
  assert.equal(chapterStop(track, 10.5), 20);
  assert.equal(chapterStop(track, 20), null);
  assert.equal(chapterStop({ duration: 101 }, 100), null);
});

test("explicit chapter ends stop the audio before a gap, with the file end handled by ended", () => {
  const track = {
    chapters: [{ title: "A", start: 0, end: 50 }, { title: "B", start: 60, end: 75 }],
    duration: 80,
  };
  assert.equal(chapterStop(track, 10), 50);
  assert.equal(chapterStop(track, 55), 60);
  assert.equal(chapterStop(track, 61), 75);
  assert.equal(chapterStop({ ...track, duration: 75 }, 61), null);
});
