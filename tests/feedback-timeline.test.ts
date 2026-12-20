import { test } from "node:test";
import assert from "node:assert/strict";
import { feedbackTimeline } from "../src/feedback/timeline.ts";
import type { FeedbackSnapshot } from "../src/feedback/context.ts";

test("timeline aligns transcript offsets to the actual recording start among redacted events", () => {
  const snapshot: FeedbackSnapshot = {
    schema: 1, pressed_at: 10_000, page: "read", viewport: { width: 300, height: 700 },
    device: { native: false, standalone: false, online: true },
    trail: [{ t: 9_500, type: "tap", page: "library", target: "button" }, { t: 12_000, type: "navigation", page: "read" }],
    recording: { started_at: 11_000, stopped_at: 14_000, duration_ms: 3000, mode: "toggle" },
  };
  const rows = feedbackTimeline(snapshot, [{ start: 0.5, end: 1, text: "synthetic speech" }]);
  assert.deepEqual(rows.map((row) => [row.at, row.kind]), [
    [9_500, "event"], [10_000, "marker"], [11_000, "marker"], [11_500, "speech"], [12_000, "event"], [14_000, "marker"],
  ]);
});
