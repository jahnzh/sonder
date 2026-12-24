// A place past the length the browser reports is kept, not cut to that length (src/short-length.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { coversWanted, reach, shortSought, wantedPlace, RETURN_WITHIN, type Short } from "../src/short-length";

const short = (over: Partial<Short> = {}): Short => ({ generation: 4, wanted: 113, target: 32.2, ...over });
const left: Short["left"] = { recordingId: "r", entry: { trackId: "t", position: 113, timestamp: 1, kind: "play" } };

test("a place within the browser's length is reached as it is, also at the very end", () => {
  assert.deepEqual(reach(113, 640), { target: 113, cut: false });
  assert.deepEqual(reach(640, 640), { target: 640, cut: false });
  assert.deepEqual(reach(113, Number.NaN), { target: 113, cut: false });
  assert.deepEqual(reach(113, Infinity), { target: 113, cut: false });
});

test("a place past it is cut to just before the end, also with a length of nothing", () => {
  assert.equal(reach(113, 32.3).cut, true);
  assert.ok(Math.abs(reach(113, 32.3).target - 32.2) < 1e-9);
  assert.deepEqual(reach(113, 0), { target: 0, cut: true });
});

test("the place asked for is the place until playback leaves it or another load comes", () => {
  assert.equal(wantedPlace(short(), 4), 113);
  assert.equal(wantedPlace(short(), 5), null);
  assert.equal(wantedPlace(short({ left }), 4), null);
  assert.equal(wantedPlace(null, 4), null);
});

test("a seek elsewhere is a place of its own; one to the cut place is the load's own", () => {
  assert.deepEqual(shortSought(short(), 4, 32.2), short());
  assert.equal(shortSought(short(), 4, 10), null);
  assert.equal(shortSought(short(), 5, 32.2), null);
});

test("a length that grows brings the player back only when it covers the place and the listener has not moved", () => {
  const read = { generation: 4, length: 640, currentTime: 32.2 };
  assert.equal(coversWanted(short(), read), true);
  assert.equal(coversWanted(short(), { ...read, length: 90 }), false);
  assert.equal(coversWanted(short(), { ...read, length: Number.NaN }), false);
  assert.equal(coversWanted(short(), { ...read, generation: 5 }), false);
  assert.equal(coversWanted(short({ left }), { ...read, currentTime: 34 }), true);
  assert.equal(coversWanted(short({ left }), { ...read, currentTime: 32.2 + RETURN_WITHIN + 1 }), false);
  assert.equal(coversWanted(short({ left }), { ...read, currentTime: 5 }), false);
  assert.equal(coversWanted(null, read), false);
});
