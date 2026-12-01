// Shows the reader's controls with a tap on the head, for the specs that need its head or its foot's transport (#662,
// #932). A tap on the head or the foot outside their controls toggles the controls (`tapBand` in
// src/components/Reader.tsx); a tap on the text no longer does. So a second tap while the first is still on its way
// hides them again: on a busy host the render after a tap took longer than the 1.5 s the earlier helper waited, it
// tapped again, the head showed for a moment, the second tap hid it, and the next click on a head button waited for a
// visible button until the test's timeout. Here a tap is repeated only when the room still says the controls are off
// once a tap can no longer be on its way: the room's `data-controls-visible` is written in the same render as the
// head's visibility.
import { expect, type Locator, type Page } from "@playwright/test";
import { emptyFootPoint } from "../../scripts/live-reader-controls.mjs";

/** How long a tap may take to show the controls before it counts as lost: the render of the reader under load. */
export const TAP_RENDER_MS = 10_000;

export async function revealControls(page: Page, room: Locator, { timeout = 30_000 } = {}) {
  // The book's text is there: the prepared text (#802).
  await expect(room.locator(".reader-viewport .prepared-text").first()).toBeVisible();
  await expect(room.locator(".reader-loading")).toHaveCount(0);
  const topbar = room.locator(".reader-topbar");
  await expect(async () => {
    if ((await room.getAttribute("data-controls-visible")) !== "true") {
      await tapHead(page, room);
      await expect(room).toHaveAttribute("data-controls-visible", "true", { timeout: TAP_RENDER_MS });
    }
    await expect(topbar).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout });
}

/**
 * A tap on the middle of the reader's head (`room` is the `.reader-room`): at rest the head names the book and the
 * chapter there, and its controls are hidden, so the tap shows or hides the controls (#932).
 */
export async function tapHead(page: Page, room: Locator) {
  const head = (await room.locator(".reader-head").boundingBox())!;
  await page.mouse.click(head.x + head.width / 2, head.y + head.height / 2);
}

/**
 * A tap on the foot beside its controls (#932): at a point where the topmost element is the foot's own and outside
 * BAND_CONTROLS (emptyFootPoint, the live checks' helper), so the foot itself takes it. Not a fixed point: with the
 * controls shown on a phone the timeline's 44-high pointer surface reaches over the foot's top padding.
 */
export async function tapFoot(page: Page, room: Locator) {
  const foot = room.locator(".reader-player");
  await expect(foot).toBeVisible();
  const point = await emptyFootPoint(foot);
  expect(point, "a point of the foot outside its controls").not.toBeNull();
  await page.mouse.click(point!.x, point!.y);
}

/**
 * A double tap at a point of the text band: Listen from here on the sentence there (#932). Both taps in one
 * `click` of two, so their events are milliseconds apart, well inside the double tap's 350 ms.
 */
export async function doubleTap(page: Page, x: number, y: number) {
  await page.mouse.click(x, y, { clickCount: 2 });
}
