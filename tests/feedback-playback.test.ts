import { test } from "node:test";
import assert from "node:assert/strict";
import { mayRestoreFeedbackPlayback, type FeedbackPlaybackState } from "../src/feedback/playback.ts";

const paused: FeedbackPlaybackState = {
  request: 2, generation: 3, recordingId: "book", trackId: "chapter", position: 42,
  paused: true, visible: true, sleepExpired: false,
};

test("feedback restores only the unchanged paused session and never seeks it", () => {
  assert.equal(mayRestoreFeedbackPlayback(paused, { ...paused, position: 42.2 }), true);
  for (const change of [
    { request: 3 }, { generation: 4 }, { recordingId: "another" }, { trackId: "next" },
    { position: 45 }, { position: NaN }, { paused: false }, { visible: false }, { sleepExpired: true },
  ]) assert.equal(mayRestoreFeedbackPlayback(paused, { ...paused, ...change }), false, JSON.stringify(change));
});
