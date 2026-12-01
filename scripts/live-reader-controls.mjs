// Helpers for the live reader checks (#413): reveal the reader's controls, wait for the control to be laid out, then use it.
//
// What the product does (src/components/Reader.tsx, src/reader.css):
// - The reader's page is a head, the text and a foot (#587). On a phone-width screen the head's controls
//   (`.reader-topbar`: Close reader, Search this book, Reader appearance, ...) and the foot's timeline and transport row are `visibility: hidden`
//   while `controlsVisible` is false; the head and the foot keep their boxes, so nothing moves when they show.
//   At rest the head names the book and the chapter and the foot shows the progress line, the time left and a
//   small Play or Pause narration. `controls = controlsVisible || desktop`; on a phone `controlsVisible` starts false.
// - There is no hide timer. A tap on the head or the foot outside their controls TOGGLES `controlsVisible` (#932;
//   a tap on the text no longer does): tapping while the controls show hides them again. The state also resets to
//   false whenever the reader remounts (opening it, closing it) and Close reader sets it false. These helpers show
//   the controls with a tap on the head (its middle names the book at rest) and hide them with a tap on the foot
//   where none of its controls is (emptyFootPoint; with the controls shown the head's middle holds controls of its
//   own, and the foot's top is the timeline's pointer surface).
// - In pages mode a tap on the text's outer 15% turns the page; a double tap on a sentence is Listen from here.
// - A tap only registers once the reader is mounted and listens; before that the tap is swallowed and the controls
//   stay hidden.
// So a click on a control must (1) tap only while the controls are hidden, (2) confirm that they appeared, retrying
// a swallowed tap, and (3) wait for the control to have a stable box before clicking.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * What a tap in the head or the foot must not be on to show or hide the controls: `BAND_CONTROLS` of
 * src/reader-taps.ts, copied because the live checks run without TypeScript (tests/live-reader-controls.test.mjs keeps
 * the two equal).
 */
export const BAND_CONTROLS = 'button, a[href], input, select, textarea, label, [role="slider"], [role="button"], [role="spinbutton"], [role="radiogroup"], [data-message-action], .reader-audio-timeline, .reader-foot-popup, .reader-foot-select';

/**
 * A point of the foot (`foot` is the `.reader-player` locator) where a tap reaches the foot itself and none of its
 * controls, so it shows or hides the controls (#932), or null: the topmost element there is inside the foot and
 * outside BAND_CONTROLS. With the controls shown on a phone the top of the foot is the timeline's 44-high pointer
 * surface (it reaches over the foot's top padding), so the search starts at the bottom row, where the gaps between
 * the button groups and the safe-area padding are the foot's own, and works outwards from the middle.
 */
export function emptyFootPoint(foot) {
  return foot.evaluate((element, controls) => {
    const box = element.getBoundingClientRect();
    for (let y = box.bottom - 3; y >= box.top + 1; y -= 4)
      for (let step = 0; step <= box.width / 2; step += 4)
        for (const x of [box.left + box.width / 2 - step, box.left + box.width / 2 + step]) {
          const hit = element.ownerDocument.elementFromPoint(x, y);
          if (hit && element.contains(hit) && !hit.closest(controls)) return { x: Math.round(x), y: Math.round(y) };
        }
    return null;
  }, BAND_CONTROLS);
}

const sameBox = (a, b) =>
  Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;

/**
 * Wait until `locator` has a non-empty bounding box that is the same on two successful reads in a row.
 * `boundingBox()` is null while the element is hidden or detached: reading `.x` of that crashed the checks.
 *
 * Each read may take the whole remaining budget. Resolving a role locator costs time in proportion to the
 * page: in Lyrics mode every sentence of the book is a <button> (12,000 in a long book), and one
 * `getByRole("button", { name: "Pause narration" })` took about 3 s while playback re-rendered them. A fixed
 * 1 s limit per read made almost every read time out, so two good reads never came in a row although the
 * button never moved (#413). A read that runs out of time says nothing about where the element is, so it
 * keeps the previous box; a read that finds the element hidden (null) or zero-sized starts over.
 */
export async function waitForBox(locator, { timeout = 25000, interval = 100, description = "element", wait = sleep, clock = Date.now } = {}) {
  const deadline = clock() + timeout;
  let previous = null;
  let last = "no read";
  for (;;) {
    let box = null;
    let timedOut = false;
    try {
      box = await locator.boundingBox({ timeout: Math.max(1, deadline - clock()) });
    } catch (error) {
      // Playwright throws a timeout when no element matched in time; any other error is real.
      if (!/timeout/i.test(String(error?.message))) throw error;
      timedOut = true;
    }
    if (timedOut) last = "no element matched in time";
    else if (!box) {
      previous = null;
      last = "hidden";
    } else if (!(box.width > 0 && box.height > 0)) {
      previous = null;
      last = "zero-sized";
    } else if (previous && sameBox(previous, box)) return box;
    else {
      last = previous ? "it keeps moving" : "one read so far";
      previous = box;
    }
    if (clock() >= deadline) throw new Error(`${description} has no stable bounding box after ${timeout} ms (last read: ${last})`);
    await wait(interval);
  }
}

async function waitUntil(predicate, { timeout, interval = 50, wait = sleep, clock = Date.now }) {
  const deadline = clock() + timeout;
  for (;;) {
    if (await predicate()) return true;
    if (clock() >= deadline) return false;
    await wait(interval);
  }
}

/**
 * Controls for the reader room (`room` is the `.inline-reader` locator). `page` supplies the mouse.
 * `timeout` bounds each reveal; `settle` is how long a tap may take to show the bar before it counts as swallowed.
 */
export function createReaderControls({ page, room, timeout = 25000, settle = 1500, attempts = 3, wait = sleep, clock = Date.now }) {
  const topbar = room.locator(".reader-topbar");
  const timing = { wait, clock };
  // Points along the head or the foot; a retry presses elsewhere in case a control took the tap.
  const fractions = [0.5, 0.42, 0.58];
  let taps = 0;

  // To show the controls a tap on the head's middle; to hide them one on the foot where nothing but the foot is
  // (emptyFootPoint).
  const tap = async (show) => {
    if (show) {
      const box = await waitForBox(room.locator(".reader-head"), { timeout, description: "reader head", ...timing });
      await page.mouse.click(box.x + box.width * fractions[taps % fractions.length], box.y + box.height / 2);
    } else {
      const foot = room.locator(".reader-player");
      await waitForBox(foot, { timeout, description: "reader foot", ...timing });
      const point = await emptyFootPoint(foot);
      if (!point) throw new Error("The reader's foot has no point outside its controls to tap");
      await page.mouse.click(point.x, point.y);
    }
    taps += 1;
  };

  const settleTo = (visible) => waitUntil(async () => (await topbar.isVisible()) === visible, { timeout: settle, ...timing });

  // Toggle until the top bar is in the wanted state. The state is checked before every tap: a tap on a shown bar hides it.
  const setBar = async (visible) => {
    if (!(await room.count())) return false;
    const deadline = clock() + timeout;
    for (;;) {
      if ((await topbar.isVisible()) === visible) return true;
      if (clock() >= deadline) throw new Error(`Reader controls did not ${visible ? "appear" : "hide"} after ${taps} tap(s)`);
      await tap(visible);
      await settleTo(visible);
    }
  };

  /** Show the top bar and player controls; with `control`, also wait until it has a stable box. */
  const show = async (control, description = "control") => {
    const present = await setBar(true);
    if (control) await waitForBox(control, { timeout, description, ...timing });
    return present;
  };

  /** Hide the top bar again (the checks of the page want it clear of the controls). */
  const hide = () => setBar(false);

  /**
   * Turn the page: in pages mode, a tap on the text's outer 15% edge (staying left of the 34 px right rail grip);
   * in scroll mode, scroll one screen through the viewport (#932 disables edge taps in scroll mode).
   */
  const turn = async (direction = "next") => {
    const viewport = room.locator(".reader-viewport");
    const box = await waitForBox(viewport, { timeout, description: "reader viewport", ...timing });
    const mode = typeof viewport.getAttribute === "function" ? await viewport.getAttribute("data-mode") : null;
    if (mode === "scroll") {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, direction === "next" ? Math.round(box.height * 0.9) : -Math.round(box.height * 0.9));
      return;
    }
    await page.mouse.click(box.x + box.width * (direction === "next" ? 0.9 : 0.1), box.y + box.height / 2);
  };

  /**
   * Reveal the controls, wait for `control` to be stable and click it. A click that fails because the
   * controls hid or the layout moved in between is repeated from the reveal.
   */
  const click = async (control, description = "control") => {
    let last;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        await show(control, description);
        await control.click({ timeout: 5000 });
        return;
      } catch (error) {
        last = error;
      }
    }
    throw new Error(`${description}: ${last?.message ?? last}`);
  };

  /**
   * Listen from here on the sentence at `point`: a double tap there (#932), its two taps in one click of two, so they
   * are milliseconds apart, well inside the reader's 350 ms. In pages mode the point must be in the text's middle 70%
   * (narratedPressPoints gives only such points).
   */
  const listen = async (point) => {
    await page.mouse.click(point.x, point.y, { clickCount: 2 });
  };

  return { show, hide, click, turn, listen, topbar };
}

/**
 * Whether the narrated-sentence highlight is drawn on the page the reader shows (`room` is a `.reader-room`).
 * In pages mode the prepared text is as wide as its part's columns and the reader's viewport clips it to one page (in
 * scroll mode, as long as its parts), so the highlight is rendered (Playwright's toBeVisible holds) anywhere in a
 * loaded part: this measures each of its line boxes against the viewport instead (#501 review). The browser specs use
 * the same measure.
 */
export function narratedOnPage(room) {
  return room.locator(".reader-viewport").evaluate((host) => {
    const bounds = host.getBoundingClientRect();
    // The reader marks the sentence's own elements (#802); their line boxes are the highlight.
    for (const mark of host.querySelectorAll(".sonder-follow")) {
      for (const rect of mark.getClientRects?.() ?? []) {
        const width = Math.min(bounds.right, rect.right) - Math.max(bounds.left, rect.left);
        const height = Math.min(bounds.bottom, rect.bottom) - Math.max(bounds.top, rect.top);
        if (width > 2 && height > 2) return true;
      }
    }
    return false;
  });
}

/**
 * Where a double tap for Listen from here may land on the narrated sentence (#742, #932), from the highlight's own
 * rectangles (`rects`, each {left, top, right, bottom} in the page's coordinates, one per line of the sentence) and
 * the reader viewport (`bounds`). Each line's part on the page the reader shows gives one point, its centre, the
 * widest line first; a centre in the outer 15% on either side (`edge`, the reader's EDGE in src/reader-taps.ts) is
 * left out, since a tap there turns the page in pages mode.
 *
 * Not the highlight's bounding box: a sentence that starts in the middle of a line and runs on to the next has a box
 * from the left edge of the text, so a point near its left edge is on the sentence before, which on a partly mapped
 * edition may be unmapped (then the press asks for a map instead of listening from here). A sentence that crosses a
 * page also has lines on the pages beside this one, outside the viewport.
 */
export function narratedPressPoints(rects, bounds, { minWidth = 8, minHeight = 4, edge = 0.15 } = {}) {
  const lines = [];
  const width = bounds.right - bounds.left;
  for (const rect of rects) {
    const left = Math.max(bounds.left, rect.left), right = Math.min(bounds.right, rect.right);
    const top = Math.max(bounds.top, rect.top), bottom = Math.min(bounds.bottom, rect.bottom);
    const x = (left + right) / 2;
    if (x < bounds.left + width * edge || x > bounds.right - width * edge) continue;
    if (right - left >= minWidth && bottom - top >= minHeight) lines.push({ x, y: (top + bottom) / 2, width: right - left });
  }
  return lines.sort((a, b) => b.width - a.width).map(({ x, y }) => ({ x, y }));
}

/**
 * A point on the narrated sentence where a double tap reaches the book's text, or null (`room` is a `.reader-room`):
 * narratedPressPoints over the highlight's rectangles, the first whose spot on the page is the prepared text itself,
 * not a control drawn over it.
 */
export async function narratedPressPoint(room) {
  const { rects, bounds } = await room.locator(".reader-viewport").evaluate((host) => {
    const box = host.getBoundingClientRect();
    // The highlight's rectangles: the line boxes of every element of the marked sentence (#802).
    const boxes = [...host.querySelectorAll(".sonder-follow")].flatMap((element) => [...(element.getClientRects?.() ?? [])]);
    const rects = boxes.map((b) => ({ left: b.left, top: b.top, right: b.right, bottom: b.bottom }));
    return { rects, bounds: { left: box.left, top: box.top, right: box.right, bottom: box.bottom } };
  });
  const points = narratedPressPoints(rects, bounds);
  if (!points.length) return null;
  const hits = await room.page().evaluate((points) => points.map(({ x, y }) => {
    // The book's text is what is there: the prepared text itself.
    const hit = document.elementFromPoint(x, y);
    return !!hit?.closest?.(".prepared-text");
  }), points);
  return points.find((_, index) => hits[index]) ?? null;
}

/**
 * Only the elements of `locator` that are shown (#794). The redesign keeps hidden copies of some controls (the foot's
 * transport while the controls are off, a phone and a desktop variant of a row), and a check that clicked the first
 * match of a name waited on a hidden duplicate until it timed out. Every click of the slice pass goes through this.
 */
export const shown = (locator) => locator.filter({ visible: true });
