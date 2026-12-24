import { test } from "node:test";
import assert from "node:assert/strict";
import { recoverNativeCheckpoint } from "../src/native-checkpoint";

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
