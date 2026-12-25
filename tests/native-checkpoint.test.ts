import { test } from "node:test";
import assert from "node:assert/strict";
import { lateDecision, mergeOpening, recoverNativeCheckpoint, type LateOpening } from "../src/native-checkpoint";

test("a native sleep stop restores only its own account and server when it is the newest progress", () => {
  const checkpoint = { recordingId: "book", trackId: "part", userId: 1, serverOrigin: "https://example.test",
    position: 83, duration: 300, updatedAt: 200 };
  const older = { recordingId: "book", trackId: "part", position: 12, duration: 300, updatedAt: 100 };
  assert.deepEqual(recoverNativeCheckpoint(checkpoint, older, 1, "https://example.test"),
    { ...older, position: 83, updatedAt: 200 });
  assert.equal(recoverNativeCheckpoint(checkpoint, { ...older, updatedAt: 201 }, 1, "https://example.test"), null);
  assert.equal(recoverNativeCheckpoint(checkpoint, { ...older, updatedAt: 200 }, 1, "https://example.test"), null,
    "the page's own save of a headphone jump, made in the same millisecond");
  assert.equal(recoverNativeCheckpoint(checkpoint, older, 2, "https://example.test"), null);
  assert.equal(recoverNativeCheckpoint(checkpoint, older, 1, "https://other.test"), null);
  assert.equal(recoverNativeCheckpoint({ ...checkpoint, position: NaN }, older, 1, "https://example.test"), null);
});

const HOURS_2 = 7200;
const place = { recordingId: "book", trackId: "part", position: HOURS_2, duration: 9000, updatedAt: 1000 };
const opened: LateOpening = { recordingId: "book", trackId: "part", position: 60, savedAt: 100, chosen: false, openedAt: 1005 };
const at = (position: number, trackId = "part") => ({ trackId, position });
const decide = (change: Partial<Parameters<typeof lateDecision>[0]>) =>
  lateDecision({ place, opened, now: at(63), newestAt: 1010, server: undefined, ...change });

test("a late place is taken while the listener is where the book opened, and goes to the history once they moved on", () => {
  assert.equal(decide({}), "take");
  assert.equal(decide({ now: at(70) }), "take");
  assert.equal(decide({ now: at(71) }), "history", "played on for longer");
  assert.equal(decide({ now: at(30) }), "history", "went back");
  assert.equal(decide({ now: at(63, "other") }), "history", "in another file");
  assert.equal(decide({ opened: { ...opened, chosen: true } }), "history", "a chapter was chosen");
  assert.equal(decide({ now: at(HOURS_2 + 1) }), "drop", "the listener is there already");
});

test("a late place that would have lost in time too is passed over, and one of another device since then stays", () => {
  assert.equal(decide({ opened: { ...opened, savedAt: 1000 } }), "drop");
  const server = { recordingId: "book", trackId: "part", duration: 9000, updatedAt: 1010 };
  assert.equal(decide({ server: { ...server, position: 63 } }), "take", "this page's own save");
  assert.equal(decide({ server: { ...server, position: 8000 } }), "history");
});

test("a place put aside with no opening known is never lost", () => {
  assert.equal(decide({ opened: null }), "history");
  assert.equal(decide({ opened: { ...opened, recordingId: "another" } }), "history");
  assert.equal(decide({ opened: null, newestAt: 900 }), "take");
});

test("a second opening without an answer still finds the place of the first", () => {
  const again = mergeOpening(opened, { ...opened, position: 65, savedAt: 1010, openedAt: 2000 });
  assert.deepEqual(again, { ...opened, openedAt: 2000 });
  assert.equal(decide({ opened: again, now: at(66) }), "take");
  const moved = mergeOpening(opened, { ...opened, position: 500, savedAt: 1010, openedAt: 2000 });
  assert.equal(decide({ opened: moved, now: at(500) }), "history");
  assert.deepEqual(mergeOpening({ ...opened, recordingId: "another" }, opened), opened);
});
