// The reader's taps (#932, ADR 0019 amended 2026-12-01). The head and the foot are always there, so a tap on either
// (outside its controls) shows or hides the reader's controls, and the book's text keeps its taps for reading:
// - pages mode: a tap on the band's outer 15% on the left or the right turns the page at once; a swipe turns it too;
// - a double tap on a sentence, in the middle 70% in pages mode or anywhere in scroll mode, is Listen from here;
// - a single tap in the middle never opens the controls; when controls are already shown on a phone, it (and a page
//   turn or scroll) hides them once no second tap arrives (#947);
// - a long press on a word looks it up in the Guide (#936), and a selected phrase puts Look up in the foot;
// - a tap on a Term highlight opens its Lookup card (#937), before an edge's turn (`readRelease`).
// Taps are timed by their events' own timestamps, as every tap of the reader is (#589).

/** Pages mode: a tap nearer the band's left or right edge than this share of its width turns the page. */
export const EDGE = 0.15;
/** A second tap within this long of the first, */
export const DOUBLE_TAP_MS = 350;
/** and at most this far from it (px, either way), makes a double tap. */
export const DOUBLE_TAP_REACH = 32;

/** A tap on the text band: where (in the page and as a share of the band's width) and when (the event's timestamp). */
export type Tap = { x: number; y: number; time: number; fraction: number };
export type TapAction = "previous" | "next" | "listen";

/**
 * Whether a press at `tap` arrives within the double-tap window and reach of `pending` (and outside pages mode's
 * outer edge turn zones): used on pointerdown to suppress native browser double-tap text selection before it starts.
 */
export function isSecondTap(pending: Tap | null, tap: Tap, mode: "pages" | "scroll"): boolean {
  if (!pending) return false;
  if (mode === "pages" && (tap.fraction < EDGE || tap.fraction > 1 - EDGE)) return false;
  const gap = tap.time - pending.time;
  return gap >= 0 && gap <= DOUBLE_TAP_MS && Math.abs(tap.x - pending.x) <= DOUBLE_TAP_REACH && Math.abs(tap.y - pending.y) <= DOUBLE_TAP_REACH;
}

/**
 * What a tap does, given the tap before it that still waits for a second one (`pending`), and the tap that waits
 * after it. An edge tap in pages mode and a double tap leave nothing waiting, so two quick taps on an edge turn two
 * pages and a third quick tap in the middle is a first tap again.
 */
export function readTap(pending: Tap | null, tap: Tap, mode: "pages" | "scroll"): { action: TapAction | null; pending: Tap | null } {
  if (mode === "pages" && (tap.fraction < EDGE || tap.fraction > 1 - EDGE)) return { action: tap.fraction < EDGE ? "previous" : "next", pending: null };
  if (isSecondTap(pending, tap, mode)) return { action: "listen", pending: null };
  return { action: null, pending: tap };
}

/** A press that moved sideways farther than this (px), and more than up or down, is a swipe that turns the page. */
export const SWIPE = 50;

/** What a press that ended in the text band does (`readRelease`). */
export type Release =
  | { kind: "term" }
  | { kind: "listen" }
  | { kind: "turn"; action: "previous" | "next" }
  | { kind: "selection" }
  | { kind: "none" };

/**
 * What a press that ended does, in this order (#937 on top of #943):
 * 1. a tap on a Term highlight opens its Lookup card, also in pages mode's outer 15%, and is no half of a double tap;
 * 2. any other tap is read by `readTap` (an edge turn, or Listen from here on a double tap) before any selection is
 *    asked for, since a mouse's double click selects its word on the second press, before it ends;
 * 3. a press that was no tap and left text selected (a mouse dragged over a phrase) is that selection;
 * 4. else a sideways swipe turns the page.
 * `tap` is the press as a tap, or null when it moved too far or lasted too long; `selected` is asked only at step 3.
 */
export function readRelease(
  pending: Tap | null,
  tap: Tap | null,
  press: { onTerm: boolean; selected: () => boolean; dx: number; dy: number },
  mode: "pages" | "scroll",
): { release: Release; pending: Tap | null } {
  if (tap) {
    if (press.onTerm) return { release: { kind: "term" }, pending: null };
    const read = readTap(pending, tap, mode);
    return { release: read.action === "listen" ? { kind: "listen" } : read.action ? { kind: "turn", action: read.action } : { kind: "none" }, pending: read.pending };
  }
  if (press.selected()) return { release: { kind: "selection" }, pending: null };
  if (Math.abs(press.dx) > SWIPE && Math.abs(press.dx) > Math.abs(press.dy)) return { release: { kind: "turn", action: press.dx > 0 ? "previous" : "next" }, pending: null };
  return { release: { kind: "none" }, pending: null };
}

/**
 * What a tap in the head or the foot must not be on to show or hide the controls: a control (a button, the slider,
 * a link, a field), the timeline it belongs to, a message's own action (Undo) or a setting's pop-up.
 */
export const BAND_CONTROLS = 'button, a[href], input, select, textarea, label, [role="slider"], [role="button"], [role="spinbutton"], [role="radiogroup"], [data-message-action], .reader-audio-timeline, .reader-foot-popup, .reader-foot-select';

/** Whether a tap on `target`, inside the head or the foot, shows or hides the reader's controls. */
export function bandTapToggles(target: EventTarget | null) {
  const element = target as Element | null;
  return typeof element?.closest === "function" && !element.closest(BAND_CONTROLS);
}
