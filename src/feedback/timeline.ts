import type { FeedbackSnapshot } from "./context";

export type TranscriptSegment = { start: number; end: number; text: string };
export type TimelineEntry = { at: number; text: string; kind: "speech" | "event" | "marker" };

/** Speech offsets start at the recorder's clock, not at the button press. */
export function feedbackTimeline(snapshot: FeedbackSnapshot, segments: TranscriptSegment[]): TimelineEntry[] {
  const rows: TimelineEntry[] = [{ at: snapshot.pressed_at, text: "Feedback started", kind: "marker" }];
  if (snapshot.recording) {
    rows.push({ at: snapshot.recording.started_at, text: "Recording started", kind: "marker" });
    rows.push({ at: snapshot.recording.stopped_at, text: "Recording stopped", kind: "marker" });
    for (const segment of segments) rows.push({ at: snapshot.recording.started_at + segment.start * 1000, text: segment.text, kind: "speech" });
  }
  for (const event of snapshot.trail) {
    const label = event.type === "tap" ? `Tap ${event.target || "control"}` : event.type === "navigation" ? `Open ${event.page}` : event.type;
    rows.push({ at: event.t, text: label, kind: "event" });
  }
  return rows.sort((a, b) => a.at - b.at);
}
