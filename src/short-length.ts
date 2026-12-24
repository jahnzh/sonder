// A place past the length the browser reports is kept, not cut to that length.
//
// The length of a file is the browser's own reading: a stream it has only read the start of, or a file whose length it
// has to estimate, can come out far too short, and it can grow once more of the file is read. The player sought to
// `length - 0.1` then and saved that as the listening place, so opening a book was enough to lose its place (113 s of a
// chapter of 640 s became 32 s, on this device and on the server).
//
// Now the place asked for stays the place while the element stands at the end of what the browser says there is
// (`Short`): it is what the player shows, saves and hands to another source. It ends in one of three ways:
// - the length grows to cover it: the player goes there;
// - playback starts from the end instead: the element's place is the place from then on, and the one asked for goes to
//   Position history (`left`). A length that grows a moment later still brings the player to it;
// - any other seek or load: that is the place.
//
// Whatever length the server has for the file does not matter here: it can be missing or wrong too.
import type { PositionEntry } from "./position-history";

/** A place the browser's length does not reach: the one asked for, and where the element stands instead. */
export type Short = {
  generation: number;
  wanted: number;
  target: number;
  /** Playback started from `target`: what went to Position history, null when the two are too near for an entry. */
  left?: { recordingId: string; entry: PositionEntry | null };
};

/** Seeks and history take places this near each other (seconds) for the same one. */
export const SAME_PLACE = 1;
/** How far the listener may have played on (seconds) for a length that grows to bring the player back. */
export const RETURN_WITHIN = 10;

/** Where a seek to `wanted` goes, and whether the browser's length cut it (an unread length, NaN, cuts nothing). */
export function reach(wanted: number, length: number): { target: number; cut: boolean } {
  const cut = wanted > length;
  // A tenth before the end: a seek to the very end ends the file.
  return { target: cut ? Math.max(0, length - 0.1) : wanted, cut };
}

/** The place asked for, while the element only stands short of it; null once playback left it or nothing was cut. */
export function wantedPlace(short: Short | null, generation: number): number | null {
  return short && short.generation === generation && !short.left ? short.wanted : null;
}

/** The element was sent to `soughtTo`: anywhere but its cut place is a place of its own. */
export function shortSought(short: Short | null, generation: number, soughtTo: number): Short | null {
  if (!short || short.generation !== generation) return null;
  return Math.abs(soughtTo - short.target) <= SAME_PLACE ? short : null;
}

/** Whether a length read again now covers the place asked for, and the listener is still where it was cut. */
export function coversWanted(short: Short | null, read: { generation: number; length: number; currentTime: number }): boolean {
  if (!short || short.generation !== read.generation || !(read.length >= short.wanted)) return false;
  const played = read.currentTime - short.target;
  return !short.left || (played >= -SAME_PLACE && played <= RETURN_WITHIN);
}
