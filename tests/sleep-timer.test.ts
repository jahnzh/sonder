import { test } from "node:test";
import assert from "node:assert/strict";
import { chapterBoundaries, chapterSleepPlan, chapterStop, formatSleep, SLEEP_CHOICES, sleepShown } from "../src/sleep-timer";
import type { Track } from "../src/types";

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

test("the fade follows explicit chapter continuations across files and uses real boundaries", () => {
  const track = (id: string, duration: number, chapters: Track["chapters"]): Track => ({
    id, duration, chapters, recordingId: "book", title: id, index: 0, source: "", sourceType: "local",
  });
  const tracks = [
    track("one", 100, [{ title: "first", start: 0, end: 70 }, { title: "second", start: 80 }]),
    track("two", 50, [{ title: "second", start: 0, continuesPrevious: true }, { title: "third", start: 20 }]),
    track("three", 50, [{ title: "another", start: 0 }]),
  ];
  assert.deepEqual(chapterBoundaries(tracks[0]), [70, 80]);
  assert.equal(chapterSleepPlan(tracks, "one", 65)?.remaining, 5);
  assert.equal(chapterSleepPlan(tracks, "one", 90)?.remaining, 30);
  assert.equal(chapterSleepPlan(tracks, "one", 90)?.tailSeconds, 20);
  assert.equal(chapterSleepPlan(tracks, "one", 90)?.targetTrackId, "two");
  assert.equal(chapterSleepPlan(tracks, "one", 90)?.targetPosition, 20);
  assert.equal(chapterSleepPlan(tracks, "one", 65)?.targetTrackId, "one");
  assert.equal(chapterSleepPlan(tracks, "two", 10)?.remaining, 10);
  assert.equal(chapterSleepPlan(tracks, "two", 30)?.remaining, 20);
  assert.equal(chapterSleepPlan(tracks, "missing", 0), null);
});
