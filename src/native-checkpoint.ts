import type { NativePlaybackCheckpoint } from "./audio-backend";
import type { Progress } from "./types";
import { RETURN_WITHIN, SAME_PLACE } from "./short-length";

/**
 * A start waits this long for the Android service to tell its place; without an answer it goes on from the saved one,
 * and an answer that comes later is still worked through (`lateDecision`).
 */
export const CHECKPOINT_TIMEOUT_MS = 5000;

/** A native stop belongs only to its original account and server and must be newer than both saves. */
export function recoverNativeCheckpoint(checkpoint: NativePlaybackCheckpoint | null, current: Progress | undefined,
                                        owner: number, origin: string): Progress | null {
  if (!checkpoint || checkpoint.userId !== owner || checkpoint.serverOrigin !== origin ||
      !checkpoint.recordingId || !checkpoint.trackId || !Number.isFinite(checkpoint.position) || checkpoint.position < 0 ||
      !Number.isFinite(checkpoint.duration) || checkpoint.duration < 0 || !Number.isFinite(checkpoint.updatedAt) ||
      checkpoint.updatedAt <= (current?.updatedAt ?? 0)) return null;
  return { recordingId: checkpoint.recordingId, trackId: checkpoint.trackId, position: checkpoint.position,
    duration: checkpoint.duration, updatedAt: checkpoint.updatedAt };
}

/** A book opened without the service's answer: where, and the time of the save it was opened from. */
export type LateOpening = {
  recordingId: string;
  trackId: string;
  position: number;
  savedAt: number;
  /** The listener chose that place (a chapter, a sentence), so a later answer does not move them. */
  chosen: boolean;
  openedAt: number;
};

type Place = { trackId: string; position: number };
const near = (a: Place | null | undefined, b: Place, ahead: number) =>
  !!a && a.trackId === b.trackId && a.position >= b.position - SAME_PLACE && a.position <= b.position + ahead;

/**
 * What becomes of a place the service kept that a page opened a book without. `now` is where the listener is: the
 * player's place while it holds the book, else the newest save.
 * - "take": go there, as the opening would have done;
 * - "history": the listener has gone on elsewhere, so the place goes to Position history;
 * - "drop": the listener is there, or the opening would have passed it over too.
 */
export function lateDecision(input: {
  place: Progress; opened: LateOpening | null; now: Place | null; newestAt: number; server: Progress | null | undefined;
}): "take" | "history" | "drop" {
  const { place, opened, now, server } = input;
  if (now && near(now, place, SAME_PLACE)) return "drop";
  if (!opened || opened.recordingId !== place.recordingId) return place.updatedAt > input.newestAt ? "take" : "history";
  if (place.updatedAt <= opened.savedAt) return "drop";
  // Another device went on after the service did.
  if (server && server.updatedAt > place.updatedAt && !near(server, opened, RETURN_WITHIN)) return "history";
  return !opened.chosen && (!now || near(now, opened, RETURN_WITHIN)) ? "take" : "history";
}

/** A second opening before the first one's place was found keeps the first one's time; a move since is a choice. */
export function mergeOpening(before: LateOpening | null, opening: LateOpening): LateOpening {
  if (before?.recordingId !== opening.recordingId) return opening;
  const savedAt = Math.min(before.savedAt, opening.savedAt);
  return near(opening, before, RETURN_WITHIN)
    ? { ...opening, savedAt, position: before.position, chosen: before.chosen || opening.chosen }
    : { ...opening, savedAt, chosen: true };
}
