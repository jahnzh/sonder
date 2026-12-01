import test from "node:test";
import assert from "node:assert/strict";
import { BAND_CONTROLS, bandTapToggles, DOUBLE_TAP_MS, DOUBLE_TAP_REACH, EDGE, isSecondTap, readRelease, readTap, type Tap } from "../src/reader-taps";

// The reader's taps on the text band (#932, #947, ADR 0019 amended 2026-12-01): in pages mode a tap on the outer 15%
// of the band turns the page at once; a second tap close by and soon after the first, in the middle band (pages) or
// anywhere (scroll), is Listen from here. A single tap in the middle never opens the controls; when controls are
// already shown on a phone, the view hides them once no second tap arrives.
const at = (fraction: number, time: number, x = fraction * 400, y = 300): Tap => ({ x, y, time, fraction });

test("pages mode: a tap on the outer 15% turns the page at once, without waiting for a second tap", () => {
  assert.equal(EDGE, 0.15);
  assert.deepEqual(readTap(null, at(0.05, 0), "pages"), { action: "previous", pending: null });
  assert.deepEqual(readTap(null, at(0.14, 0), "pages"), { action: "previous", pending: null });
  assert.deepEqual(readTap(null, at(0.86, 0), "pages"), { action: "next", pending: null });
  assert.deepEqual(readTap(null, at(0.99, 0), "pages"), { action: "next", pending: null });
});

test("pages mode: a single tap in the middle 70% returns no readTap action (waits for a second tap)", () => {
  for (const fraction of [0.15, 0.3, 0.5, 0.7, 0.85]) {
    const tap = at(fraction, 1000);
    assert.deepEqual(readTap(null, tap, "pages"), { action: null, pending: tap }, `fraction ${fraction}`);
  }
});

test("pages mode: a double tap in the middle 70% is Listen from here", () => {
  const first = readTap(null, at(0.5, 1000), "pages");
  assert.deepEqual(readTap(first.pending, at(0.51, 1000 + DOUBLE_TAP_MS), "pages"), { action: "listen", pending: null });
});

test("pages mode: two quick taps on an edge turn two pages, never Listen from here", () => {
  let pending: Tap | null = null;
  const actions = [];
  for (const time of [0, 120]) {
    const read = readTap(pending, at(0.92, time), "pages");
    actions.push(read.action);
    pending = read.pending;
  }
  assert.deepEqual(actions, ["next", "next"]);
  pending = null;
  for (const time of [0, 120]) pending = readTap(pending, at(0.08, time), "pages").pending;
  assert.equal(pending, null);
});

test("pages mode: a tap in the middle then one on an edge turns the page; an edge tap then a middle tap waits again", () => {
  const middle = readTap(null, at(0.5, 0), "pages");
  assert.deepEqual(readTap(middle.pending, at(0.9, 100), "pages"), { action: "next", pending: null });
  const edge = readTap(null, at(0.9, 0), "pages");
  const after = at(0.5, 100);
  assert.deepEqual(readTap(edge.pending, after, "pages"), { action: null, pending: after });
});

test("scroll mode: a tap anywhere, edges included, waits for a second; the double tap is Listen from here", () => {
  for (const fraction of [0.02, 0.5, 0.98]) {
    const first = at(fraction, 0);
    assert.deepEqual(readTap(null, first, "scroll"), { action: null, pending: first });
    assert.deepEqual(readTap(first, at(fraction, 200), "scroll"), { action: "listen", pending: null }, `fraction ${fraction}`);
  }
});

test("a second tap too late or too far away is a new first tap", () => {
  const first = at(0.5, 0);
  const late = at(0.5, DOUBLE_TAP_MS + 1);
  assert.deepEqual(readTap(first, late, "scroll"), { action: null, pending: late });
  const far = { ...at(0.5, 100), y: first.y + DOUBLE_TAP_REACH + 1 };
  assert.deepEqual(readTap(first, far, "scroll"), { action: null, pending: far });
  // A clock that went back (two pointers' events out of order) is not a double tap either.
  const earlier = at(0.5, -10);
  assert.deepEqual(readTap(first, earlier, "scroll"), { action: null, pending: earlier });
});

test("a third quick tap starts over: a double tap listens once", () => {
  let pending: Tap | null = null;
  const actions = [];
  for (const time of [0, 100, 200]) {
    const read = readTap(pending, at(0.5, time), "pages");
    actions.push(read.action);
    pending = read.pending;
  }
  assert.deepEqual(actions, [null, "listen", null]);
});

// The head's and the foot's own taps (#932): a tap shows or hides the controls unless it is on a control. No DOM in
// the unit suite, so an element here is its tag, attributes and classes, with its parent, and `closest` matches the
// simple selectors BAND_CONTROLS is made of (a tag, `[attr]`, `[attr="value"]`, `tag[attr]`, `.class`).
type Node = { tag: string; attrs?: Record<string, string>; classes?: string[]; parent?: Node };
const matches = (node: Node, selector: string) => {
  const parsed = /^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)")?\])?(?:\.([a-z-]+))?$/.exec(selector.trim());
  assert.ok(parsed, `a simple selector: ${selector}`);
  const [, tag, attr, value, cls] = parsed;
  return (!tag || node.tag === tag) && (!attr || (node.attrs?.[attr] !== undefined && (value === undefined || node.attrs[attr] === value))) && (!cls || !!node.classes?.includes(cls));
};
const element = (node: Node) => ({
  closest(selectors: string) {
    for (let at: Node | undefined = node; at; at = at.parent) if (selectors.split(",").some((one) => matches(at!, one))) return at;
    return null;
  },
});
const room: Node = { tag: "div", classes: ["reader-room"] };
const head: Node = { tag: "header", classes: ["reader-head"], parent: room };
const foot: Node = { tag: "section", attrs: { "aria-label": "Player" }, classes: ["reader-player"], parent: room };
const timeline: Node = { tag: "div", classes: ["reader-audio-timeline"], parent: foot };
const popup: Node = { tag: "div", attrs: { role: "group" }, classes: ["reader-foot-popup"], parent: foot };
const message: Node = { tag: "div", classes: ["reader-message"], parent: foot };
const faces: Node = { tag: "div", attrs: { role: "radiogroup" }, parent: head };

for (const [what, node, toggles] of [
  ["the head itself", head, true],
  ["the head's line at rest", { tag: "span", classes: ["type-caption"], parent: { tag: "p", classes: ["reader-head-rest"], parent: head } }, true],
  ["the foot itself (a gap between its button groups)", foot, true],
  ["the foot's place at rest", { tag: "span", classes: ["reader-foot-place"], parent: { tag: "div", classes: ["reader-foot-rest"], parent: foot } }, true],
  ["a notice's sentence", { tag: "span", classes: ["reader-message-text"], parent: message }, true],
  ["Pause, a button", { tag: "button", attrs: { "aria-label": "Pause narration" }, parent: foot }, false],
  ["an icon inside a button", { tag: "svg", parent: { tag: "button", parent: head } }, false],
  ["the timeline's pointer surface", { tag: "div", classes: ["timeline-pointer-surface"], parent: timeline }, false],
  ["the timeline's time beside the slider", { tag: "span", parent: timeline }, false],
  ["the slider of a book without a recording", { tag: "input", attrs: { type: "range" }, parent: foot }, false],
  ["a setting pop-up's label", { tag: "span", classes: ["reader-foot-setting-label"], parent: popup }, false],
  ["a pop-up's stepper", { tag: "div", attrs: { role: "spinbutton" }, parent: popup }, false],
  ["Undo, the message's action", { tag: "span", parent: { tag: "div", attrs: { "data-message-action": "" }, parent: message } }, false],
  ["the gap inside Listen or read", faces, false],
  ["a link", { tag: "a", attrs: { href: "#book" }, parent: head }, false],
] as const)
  test(`a tap on ${what} ${toggles ? "shows or hides" : "does not show or hide"} the controls`, () => {
    assert.equal(bandTapToggles(element(node as Node) as unknown as EventTarget), toggles);
  });

test("a tap with no element under it toggles nothing, and BAND_CONTROLS is a list of simple selectors", () => {
  assert.equal(bandTapToggles(null), false);
  assert.equal(bandTapToggles({} as EventTarget), false);
  for (const one of BAND_CONTROLS.split(",")) assert.ok(one.trim().length > 0);
});

// The order of a press that ended (#937 on top of #943, `readRelease`): a Term highlight's tap, then a tap, then a
// selection, then a swipe.
test("a tap on a Term highlight in a page's outer 15% opens its card instead of turning, and waits for no second tap", () => {
  const asked: string[] = [];
  const press = (onTerm: boolean) => ({ onTerm, selected: () => (asked.push("selected"), false), dx: 0, dy: 0 });
  for (const fraction of [0.05, 0.95]) {
    const tap = { x: 10, y: 100, time: 1000, fraction };
    assert.deepEqual(readRelease(null, tap, press(true), "pages"), { release: { kind: "term" }, pending: null });
    // The same tap off a highlight turns the page.
    assert.deepEqual(readRelease(null, tap, press(false), "pages").release, { kind: "turn", action: fraction < 0.5 ? "previous" : "next" });
  }
  // In the middle, after a first tap: the highlight's card, not Listen from here, and nothing waits after it.
  const first = { x: 200, y: 100, time: 1000, fraction: 0.5 };
  assert.deepEqual(readRelease(first, { ...first, time: 1100 }, press(true), "pages"), { release: { kind: "term" }, pending: null });
  assert.deepEqual(asked, [], "a tap never asks for the selection");
});

test("a mouse's double click still listens though its second press selected the word; a drag over a phrase is a selection", () => {
  let asked = 0;
  const selected = () => (asked++, true);
  for (const mode of ["pages", "scroll"] as const) {
    const first = { x: 200, y: 100, time: 1000, fraction: 0.5 };
    const one = readRelease(null, first, { onTerm: false, selected, dx: 0, dy: 0 }, mode);
    assert.deepEqual(one, { release: { kind: "none" }, pending: first });
    // The second click of a double click, with the word it selected: Listen from here.
    assert.deepEqual(readRelease(one.pending, { ...first, x: 202, time: 1200 }, { onTerm: false, selected, dx: 0, dy: 0 }, mode), { release: { kind: "listen" }, pending: null });
  }
  assert.equal(asked, 0, "the selection is not asked for a tap");
  // A press that moved (no tap) and left a phrase selected is that selection, not a swipe.
  assert.deepEqual(readRelease(null, null, { onTerm: false, selected, dx: 120, dy: 2 }, "pages"), { release: { kind: "selection" }, pending: null });
  assert.equal(asked, 1);
  // Without a selection it is a swipe; a Term highlight under a swipe is no tap of it.
  const none = () => false;
  assert.deepEqual(readRelease(null, null, { onTerm: true, selected: none, dx: -120, dy: 2 }, "pages").release, { kind: "turn", action: "next" });
  assert.deepEqual(readRelease(null, null, { onTerm: false, selected: none, dx: 20, dy: 80 }, "scroll").release, { kind: "none" });
});

test("isSecondTap identifies candidate double-tap presses for selection suppression (#949)", () => {
  const first = at(0.5, 1000);
  assert.equal(isSecondTap(null, first, "pages"), false);
  assert.equal(isSecondTap(first, at(0.51, 1000 + DOUBLE_TAP_MS), "pages"), true);
  assert.equal(isSecondTap(first, at(0.51, 1000 + DOUBLE_TAP_MS + 1), "pages"), false);
  assert.equal(isSecondTap(first, { ...first, y: first.y + DOUBLE_TAP_REACH + 1, time: 1100 }, "pages"), false);
  // Outer 15% edge taps in pages mode turn pages, never double-tap Listen.
  assert.equal(isSecondTap(at(0.9, 1000), at(0.9, 1100), "pages"), false);
  assert.equal(isSecondTap(at(0.05, 1000), at(0.05, 1100), "scroll"), true);
});
