// @projects firefox, mobile-chrome, mobile-firefox, mobile-safari, webkit-iphone-now-playing, mobile-iphone-slice14
import { test, expect, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { skipOnMobile } from "./mobile";
import { applyInsets, bandBoxes, expectTextUncovered, INSET_PROFILES, intersects, type Box } from "./reader-bands";
import { tapFoot, tapHead } from "./reader-controls";
import { openRead } from "./now-playing";
import { gotoRead } from "./read-face";
import { bookText, textFrame } from "./reader-view";
import { installReaderFrames } from "./reader-frames";
installReaderFrames(test);
// The reader's page (#587, ADR 0019; boards Reader.dc.html, ReaderControls.dc.html, ReaderScroll.dc.html): a head
// of 44 and a foot of 72 that keep their boxes whether the controls show or not, plus the safe areas, and the
// text band exactly what is between them. From the prototype of #469.

test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "wait" }); });

async function fixture(page: Page, name: string) {
  const title = `${name} ${randomUUID().slice(0, 8)}`;
  const response = await page.request.post("/api/import", { multipart: { title, author: "Bands QA", file: { name: "Narration.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id;
  const book = (await (await page.request.get("/api/books")).json()).find((b: any) => b.id === id);
  const uploaded = await page.request.post(`/api/ebooks/import?workId=${book.workId}`, { multipart: { file: { name: "Bands.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title }) } } });
  expect(uploaded.ok()).toBe(true);
  return { title, book, ebook: (await uploaded.json()).id as string };
}
async function withReader(page: Page, reader: object, run: () => Promise<void>) {
  const appearance = await (await page.request.get("/api/appearance")).json();
  await page.request.put("/api/appearance", { data: { ...appearance, reader: { ...appearance.reader, ...reader } } });
  try { await run(); } finally { await page.request.put("/api/appearance", { data: appearance }); }
}
const standalone = (page: Page) => page.locator(".reader-room");
// The standalone reader (`#reader/<id>`), opened and laid out: its view sized once and settled.
async function openStandalone(page: Page, ebook: string) {
  await gotoRead(page, ebook);
  const room = standalone(page);
  await expect(bookText(page).getByText("Alice was beginning", { exact: false })).toBeVisible();
  await settled(room);
  return room;
}
// The view's resize count and the bands' boxes stay the same across two reads apart: the view is done laying out.
async function settled(room: Locator) {
  let previous = "";
  await expect.poll(async () => {
    const now = JSON.stringify([await room.locator(".reader-viewport").getAttribute("data-view-resizes"), await bandBoxes(room)]);
    const same = now === previous && !now.startsWith("[null");
    previous = now;
    return same;
  }, { intervals: [300] }).toBe(true);
}
// Where everything is that a tap must not move: the bands, the view's scroll offsets, the window's, the resize count.
async function frameState(room: Locator) {
  const boxes = await bandBoxes(room);
  const scroll = await room.locator(".reader-viewport").evaluate((host) => {
    const container = host.querySelector<HTMLElement>(".prepared-scroll");
    return { window: [window.scrollX, window.scrollY], view: container ? [container.scrollLeft, container.scrollTop] : null, resizes: host.getAttribute("data-view-resizes") };
  });
  return { boxes, scroll };
}
// Every line box of the text on the shown page, in the window's coordinates: rects of the text that lie in the
// band's columns (in pages mode the prepared text is as wide as its part's columns; only the shown page counts).
async function shownLines(room: Locator) {
  return room.locator(".reader-viewport").evaluate((host) => {
    const band = host.getBoundingClientRect(), lines: { top: number; bottom: number }[] = [];
    for (const frame of (window as any).__readerFrames(host)) {
      const doc = frame.contentDocument, at = frame.getBoundingClientRect();
      if (!doc?.body) continue;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = doc.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          const left = at.left + rect.left, right = at.left + rect.right;
          if (rect.height < 1 || right <= band.left + 1 || left >= band.right - 1) continue;
          lines.push({ top: at.top + rect.top, bottom: at.top + rect.bottom });
        }
      }
    }
    return { band: { top: band.top, bottom: band.bottom }, lines };
  });
}

for (const [mode, label] of [["paginated", "pages"], ["scroll", "scroll"]] as const)
  for (const insets of INSET_PROFILES)
    test(`the head, the text band and the foot in ${label} mode with insets ${insets.name}`, async ({ page, browserName }) => {
      const { ebook } = await fixture(page, `Bands ${label} ${insets.name}`);
      await applyInsets(page, browserName, insets);
      await withReader(page, { mode }, async () => {
        const room = await openStandalone(page, ebook);
        const window = page.viewportSize()!;
        const { head, text, foot, dock } = await expectTextUncovered(room);
        // The head is 44 plus the top inset, the foot 72 plus the bottom inset, and the text exactly between them.
        expect(head.y).toBeCloseTo(0, 0);
        expect(head.height).toBeCloseTo(44 + insets.top, 0);
        expect(foot.height).toBeCloseTo(72 + insets.bottom, 0);
        expect(foot.y + foot.height).toBeCloseTo(window.height, 0);
        expect(dock?.height ?? 0).toBe(0);
        expect(text.y).toBeCloseTo(head.y + head.height, 0);
        expect(text.y + text.height).toBeCloseTo(foot.y, 0);
        expect(text.height).toBeCloseTo(window.height - 44 - 72 - insets.top - insets.bottom, 0);
        // The insets are padding: the head's and the foot's 44 and 72 are what is tapped.
        const topbar = (await room.locator(".reader-topbar").boundingBox())!;
        expect(topbar.y).toBeCloseTo(insets.top, 0);
        expect(topbar.height).toBeCloseTo(44, 0);
        // The view's scroller is sized to the band.
        const view = (await room.locator(".reader-viewport .prepared-scroll").boundingBox())!;
        expect(view.height).toBeCloseTo(text.height, 0);
        expect(intersects(view, head) || intersects(view, foot)).toBe(false);
        if (mode === "paginated") {
          // Pages mode cuts no line at the band's edge: every line on the page lies wholly inside the band.
          const { band, lines } = await shownLines(room);
          expect(lines.length).toBeGreaterThan(3);
          const cut = lines.filter((line) => line.top < band.top - 0.5 || line.bottom > band.bottom + 0.5);
          expect(cut).toEqual([]);
        } else {
          // Scroll mode scrolls the column inside the band; the bands and the window stay where they are.
          const before = await frameState(room);
          const scrolled = await room.locator(".reader-viewport .prepared-scroll").evaluate((container) => {
            const start = container.scrollTop;
            container.scrollTop = start + 240;
            return { moved: container.scrollTop - start, overflow: container.scrollHeight > container.clientHeight };
          });
          expect(scrolled.overflow).toBe(true);
          expect(scrolled.moved).toBeGreaterThan(200);
          const after = await frameState(room);
          expect(after.boxes).toEqual(before.boxes);
          expect(after.scroll.window).toEqual([0, 0]);
          await expectTextUncovered(room);
        }
      });
    });

for (const [mode, label] of [["paginated", "pages"], ["scroll", "scroll"]] as const)
  // #932, #947: a tap on the head or the foot shows or hides the controls; a single tap in the middle of the text never
  // opens them, hides them when already shown, and moves nothing.
  test(`six taps on the head and the foot toggle the controls, one on the text only hides them when shown, and none changes a box, the scroll offset or the view's size in ${label} mode`, async ({ page, browserName }) => {
    const { ebook } = await fixture(page, `Taps ${label}`);
    await applyInsets(page, browserName, INSET_PROFILES[2]!);
    await withReader(page, { mode }, async () => {
      const room = await openStandalone(page, ebook);
      const before = await frameState(room);
      expect(Number(before.scroll.resizes)).toBeGreaterThan(0);
      const { text } = before.boxes;
      for (let tap = 0; tap < 6; tap++) {
        const shown = (await room.getAttribute("data-controls-visible")) === "true";
        // Shown by the head, then by the foot, then the head again; hidden by the foot beside its controls (the
        // head's middle then holds controls of its own).
        await (!shown && tap !== 2 ? tapHead : tapFoot)(page, room);
        await expect(room).toHaveAttribute("data-controls-visible", String(!shown));
        await expect(room.locator(".reader-topbar")).toBeVisible({ visible: !shown });
        expect(await frameState(room)).toEqual(before);
        await expectTextUncovered(room);
      }
      // A single tap in the middle of the text with controls hidden keeps them hidden (never opens them, no page turn).
      await expect(room).toHaveAttribute("data-controls-visible", "false");
      await page.mouse.click(text.x + text.width / 2, text.y + text.height / 2);
      await page.waitForTimeout(450);
      await expect(room).toHaveAttribute("data-controls-visible", "false");
      expect(await frameState(room)).toEqual(before);
      // With controls shown, a single tap in the middle of the text hides them without moving anything (#947).
      await tapHead(page, room);
      await expect(room).toHaveAttribute("data-controls-visible", "true");
      await page.mouse.click(text.x + text.width / 2, text.y + text.height / 2);
      await expect(room).toHaveAttribute("data-controls-visible", "false");
      expect(await frameState(room)).toEqual(before);
      await expectTextUncovered(room);
      // Tapping the head within the double-tap window after a prose tap keeps the freshly opened controls shown.
      await page.mouse.click(text.x + text.width / 2, text.y + text.height / 2);
      await tapHead(page, room);
      await expect(room).toHaveAttribute("data-controls-visible", "true");
      await page.waitForTimeout(450);
      await expect(room).toHaveAttribute("data-controls-visible", "true");
      // Still nothing moved or resized across all the tap checks above.
      expect(await frameState(room)).toEqual(before);
      // With Appearance docked, tapping the text leaves the controls shown.
      await room.getByRole("button", { name: "Reader appearance", exact: true }).click();
      await expect(room).toHaveAttribute("data-appearance", "docked");
      await page.mouse.click(text.x + text.width / 2, text.y + 40);
      await page.waitForTimeout(450);
      await expect(room).toHaveAttribute("data-controls-visible", "true");
      await room.getByRole("button", { name: "Close appearance", exact: true }).click();
      await expect(room).not.toHaveAttribute("data-appearance", "docked");
      // In scroll mode, scrolling by hand hides shown controls even for a small nudge within the same sentence.
      if (mode === "scroll") {
        await room.locator(".reader-viewport .prepared-scroll").evaluate((container) => { container.scrollTop += 16; });
        await expect(room).toHaveAttribute("data-controls-visible", "false");
      } else {
        await tapFoot(page, room);
        await expect(room).toHaveAttribute("data-controls-visible", "false");
      }
    });
  });

// The controls named and ordered as on ReaderControls.dc.html (Listen or Read joins the head in ticket 07; More left with
// the More sheet, #592; Sleep timer and Speed carry the board's names since ticket 03, #589).
const HEAD = ["Close reader", "Bookmark current sentence", "Search this book", "Reader appearance"];
const FOOT = ["Chapters", "Back to narration", "Back 30 seconds", /^(Play|Pause) narration$/, "Forward 30 seconds", /^Sleep timer: /, /^Speed [\d.]+ times$/];
const left = async (button: Locator) => (await button.boundingBox())!.x;
async function inOrder(scope: Locator, names: (string | RegExp)[]) {
  const buttons = names.map((name) => scope.getByRole("button", { name, exact: typeof name === "string" }));
  for (const button of buttons) await expect(button).toBeVisible();
  const xs = await Promise.all(buttons.map(left));
  expect(xs).toEqual([...xs].sort((a, b) => a - b));
  return buttons;
}
// The book in the player, paused, as the app resumes it after a reload: its saved progress, then the home page.
// (Starting playback from the library would need audio playback, which the suite's Firefox lacks, #656.)
async function inPlayer(page: Page, book: any) {
  await page.goto("about:blank");
  const response = await page.request.post("/api/progress", { data: { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 5, duration: book.tracks[0].duration, updatedAt: Date.now() } });
  expect(response.ok()).toBe(true);
  await page.goto("/");
  await expect(page.locator(".player-dock .dock-book")).toBeVisible();
}
async function playerThenOpen(page: Page, book: any, ebook: string) {
  await inPlayer(page, book);
  // Now playing loads the resumed recording's track; closed again, the book stays in the player.
  await openRead(page);
  await expect(textFrame(page.locator(".inline-reader"))).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Now playing", exact: true })).toBeHidden();
  await gotoRead(page, ebook);
  const room = standalone(page);
  await expect(bookText(page).getByText("Alice was beginning", { exact: false })).toBeVisible();
  await settled(room);
  return room;
}

test("at rest and with the controls shown as on Reader.dc.html and ReaderControls.dc.html at 390 by 844", async ({ page }) => {
  const { title, book, ebook } = await fixture(page, "Boards");
  const room = await playerThenOpen(page, book, ebook);
  const head = room.locator(".reader-head"), foot = room.locator(".reader-player");
  // At rest: "Book · Chapter" in the head, the 2-high progress line, "Chapter · N min left" and a small Play.
  await expect(head.locator(".reader-head-rest")).toBeVisible();
  await expect(head.locator(".reader-head-rest")).toHaveText(`${title} · Down the Rabbit-Hole`);
  const line = (await foot.locator(".reader-foot-line").boundingBox())!;
  expect(line.height).toBeCloseTo(2, 0);
  await expect(foot.locator(".reader-foot-place")).toHaveText(/^.+ · \d+ min left$/);
  const rest = foot.locator(".reader-foot-rest").getByRole("button", { name: "Play narration", exact: true });
  await expect(rest).toBeVisible();
  expect((await rest.boundingBox())!.height).toBeCloseTo(44, 0);
  // At rest no control is visible nor in the accessibility tree; the bands are 44 and 72.
  for (const name of [...HEAD, ...FOOT].filter((name) => name !== FOOT[3])) {
    await expect(room.getByRole("button", { name, exact: typeof name === "string" })).toHaveCount(0);
    await expect(room.getByRole("button", { name, exact: typeof name === "string", includeHidden: true })).toHaveCount(1);
  }
  // The foot's timeline is not either. (The new view's text position rail, #804, is a slider in the text band that is
  // always there.)
  await expect(foot.getByRole("slider")).toHaveCount(0);
  await expect(room.getByRole("button", { name: /^(Play|Pause) narration$/ })).toHaveCount(1);
  const atRest = await expectTextUncovered(room);
  expect(atRest.head.height).toBeCloseTo(44, 0);
  expect(atRest.foot.height).toBeCloseTo(72, 0);
  // The controls shown (a tap on the head, #932): the same boxes; the head's controls and the foot's timeline and
  // row, in the board's order.
  await tapHead(page, room);
  await expect(room.locator(".reader-topbar")).toBeVisible();
  await expect(head.locator(".reader-head-rest")).toBeHidden();
  await expect(foot.locator(".reader-foot-rest")).toBeHidden();
  const shown = await expectTextUncovered(room);
  expect(shown.head).toEqual(atRest.head);
  expect(shown.foot).toEqual(atRest.foot);
  expect(shown.text).toEqual(atRest.text);
  const headButtons = await inOrder(head, HEAD);
  for (const button of headButtons) {
    const bounds = (await button.boundingBox())!;
    expect(bounds.height).toBeCloseTo(44, 0);
    expect(bounds.y).toBeCloseTo(shown.head.y, 0);
  }
  const footButtons = await inOrder(foot, FOOT);
  const timeline = (await foot.getByRole("slider").boundingBox())!;
  expect(timeline.y).toBeGreaterThanOrEqual(shown.foot.y);
  expect(timeline.y + timeline.height).toBeLessThanOrEqual(shown.foot.y + 4 + 20 + 0.5);
  for (const button of footButtons) {
    const bounds = (await button.boundingBox())!;
    expect(bounds.height).toBeCloseTo(44, 0);
    // The row under the 20-high timeline: 4 + 20 + 4 from the foot's top.
    expect(bounds.y).toBeCloseTo(shown.foot.y + 28, 0);
  }
  // Exactly one Play or Pause at a time: the rest one has left the accessibility tree.
  await expect(room.getByRole("button", { name: /^(Play|Pause) narration$/ })).toHaveCount(1);
  // The next tap, on the foot beside its controls, hides them again.
  await tapFoot(page, room);
  await expect(room.locator(".reader-topbar")).toBeHidden();
  await expect(head.locator(".reader-head-rest")).toBeVisible();
});

// Now playing's Read face is the whole window (#593): its head and foot carry the insets, as the reader on its own does.
test("the reader inside Now playing gets the same bands with the insets", async ({ page, browserName }) => {
  const { book } = await fixture(page, "Inline bands");
  await applyInsets(page, browserName, INSET_PROFILES[2]!);
  await inPlayer(page, book);
  await openRead(page);
  const room = page.locator(".inline-reader");
  await expect(textFrame(room)).toBeVisible();
  await settled(room);
  const before = await frameState(room);
  const { head, text, foot } = await expectTextUncovered(room);
  expect(head.height).toBeCloseTo(44 + INSET_PROFILES[2]!.top, 0);
  expect(foot.height).toBeCloseTo(72 + INSET_PROFILES[2]!.bottom, 0);
  expect(text.y).toBeCloseTo(head.y + head.height, 0);
  expect(text.y + text.height).toBeCloseTo(foot.y, 0);
  await tapHead(page, room);
  await expect(room.locator(".reader-topbar")).toBeVisible();
  // The head holds Now playing's Listen or Read control after Close.
  await inOrder(room.locator(".reader-head"), HEAD.slice(0, 1));
  await expect(room.locator(".reader-head").getByRole("radiogroup", { name: "Listen or read", exact: true })).toBeVisible();
  await inOrder(room.locator(".reader-head"), HEAD.slice(1));
  await inOrder(room.locator(".reader-player"), FOOT);
  expect(await frameState(room)).toEqual(before);
});

test("the desktop's head of 60 and footer are beside the text, not over it (#595)", async ({ page }) => {
  skipOnMobile(true, "the desktop layout needs a desktop window, not a phone profile");
  await page.setViewportSize({ width: 1280, height: 800 });
  const { ebook } = await fixture(page, "Desktop bands");
  await gotoRead(page, ebook);
  const room = standalone(page);
  await expect(bookText(page).getByText("Alice was beginning", { exact: false })).toBeVisible();
  const topbar = (await room.locator(".reader-topbar").boundingBox())!, player = (await room.locator(".reader-player").boundingBox())!;
  expect(topbar.height).toBeCloseTo(60, 0);
  // The footer (DesktopReader.dc.html): 12 above, a row of 44, 16 below, and its line on top.
  expect(player.height).toBeCloseTo(73, 0);
  await expect(room.locator(".reader-head-rest")).toBeHidden();
  await expect(room.locator(".reader-foot-rest")).toBeHidden();
  await expect(room.getByRole("button", { name: "Hide contents", exact: true })).toBeVisible();
  const text: Box = (await room.locator(".reader-viewport").boundingBox())!;
  expect(intersects(topbar, text) || intersects(player, text)).toBe(false);
});
