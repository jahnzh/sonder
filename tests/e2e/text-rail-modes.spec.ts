// @projects mobile-chrome, mobile-firefox, webkit-iphone-now-playing
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expectRailBesideText, expectTextUncovered } from "./reader-bands";
import { appearancePanel, closeAppearance, openAppearance } from "./reader-appearance";
import { REST_MS } from "../../src/text-rail-model";
import { reader, installRail, type Manifest, placeOf, room, band, rail, railPlace, firstInView, thumbAt, progressWrites, AWAY, audioState, openFollowing, touchDrag } from "./text-rail-book";
// The text position rail (#804, text-rail.spec.ts) beyond a drag in scroll mode: parts asked for at rests only, the
// chapter's rail, its keys, its margin, a touch tap, a desktop, and pages mode (#803), where the rail is the same
// through the same seam and a move by the rail is a page turned by hand.
test.use({ serviceWorkers: "block" });
installRail(test);

test("a drag across unloaded parts asks for no more parts than it rests", async ({ page }) => {
  await openFollowing(page, `Rail parts ${randomUUID()}`);
  await page.waitForTimeout(1500);
  // What the page itself saw, on its own clock: every move of the held thumb, every part asked for, and the release.
  // A host under load delivers a move late, and a move that comes REST_MS after the one before is a rest to the rail,
  // as it is under a slow hand. So the rule is counted where it happens and not timed from here: by the time a part
  // is asked for, the thumb has rested at least once for every part asked for so far.
  type RailLog = { held: boolean; moves: number[]; parts: { at: number; url: string }[]; up: number };
  await page.evaluate(() => {
    const log: { held: boolean; moves: number[]; parts: { at: number; url: string }[]; up: number } = { held: false, moves: [], parts: [], up: 0 };
    (window as unknown as { __railLog: typeof log }).__railLog = log;
    const rail = document.querySelector(".text-rail")!;
    const onRail = (event: Event) => event.target instanceof Node && rail.contains(event.target);
    // On the window, before any handler of the rail's own.
    window.addEventListener("pointerdown", (event) => { if (onRail(event)) log.held = true; }, true);
    window.addEventListener("pointermove", () => { if (log.held) log.moves.push(performance.now()); }, true);
    window.addEventListener("pointerup", () => { if (log.held) { log.held = false; log.up = performance.now(); } }, true);
    const ask = window.fetch;
    window.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/\/prepared\/[0-9a-f]+\/parts\/\d+$/.test(new URL(url, location.href).pathname)) log.parts.push({ at: performance.now(), url });
      return ask.call(this, input, init);
    } as typeof window.fetch;
  });
  const seen = () => page.evaluate(() => (window as unknown as { __railLog: RailLog }).__railLog);
  const { x, y, column } = await thumbAt(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  // Pulled away, so the finger's travel is the whole book's. Across the book, then one rest: the part of that place
  // is asked for.
  await page.mouse.move(x - AWAY, y);
  for (const share of [0.2, 0.35, 0.5, 0.65, 0.8]) await page.mouse.move(x - AWAY, column.y + column.height * share);
  await page.waitForTimeout(600);
  await expect.poll(async () => (await seen()).parts.length).toBeGreaterThanOrEqual(1);
  for (const share of [0.6, 0.4, 0.25]) await page.mouse.move(x - AWAY, column.y + column.height * share);
  await page.mouse.up();
  // The release shows the place let go at, its part asked for then.
  await expect.poll(async () => Math.abs((await railPlace(page)) - 0.25)).toBeLessThan(0.03);
  const log = await seen();
  expect(log.up, "the release was seen").toBeGreaterThan(0);
  // A little under REST_MS, so a rest is never missed: the count is the most the rail may have asked for.
  const floor = REST_MS - 30;
  const whileHeld = log.parts.filter((part) => part.at < log.up);
  expect(whileHeld.length, "the rest asked for its part").toBeGreaterThanOrEqual(1);
  expect(new Set(whileHeld.map((part) => part.url)).size, "no part twice").toBe(whileHeld.length);
  whileHeld.forEach((part, at) => {
    const before = log.moves.filter((move) => move <= part.at);
    let rests = before.length && part.at - before.at(-1)! >= floor ? 1 : 0;
    for (let move = 1; move < before.length; move++) if (before[move]! - before[move - 1]! >= floor) rests++;
    expect(rests, `rests of the thumb by the time part ${at + 1} of ${whileHeld.length} was asked for`).toBeGreaterThanOrEqual(at + 1);
  });
});

test("Reading position shows the chapter: its sentences are the cuts, a drag stays in it, and the choice is in both menus", async ({ page }) => {
  await openFollowing(page, `Rail chapter ${randomUUID()}`);
  const share = async () => {
    const { y, column } = await thumbAt(page);
    return (y - column.y - 10) / (column.height - 20);
  };
  const words = () => rail(page).getAttribute("aria-valuetext");
  const chapterOf = async () => (await words())!.split(",")[0]!;
  const saved = async () => (await (await page.request.get("/api/appearance")).json()).reader.positionScope;
  // The whole book first: 30 chapters, the narration 20 sentences into the first, so the thumb is at the very top.
  await expect(rail(page)).toHaveAttribute("data-scope", "book");
  const inBook = await share();
  expect(inBook).toBeLessThan(0.01);
  const chapter = await chapterOf();
  try {
    // The reader's own menu: Appearance, Reading position.
    await openAppearance(page, room(page));
    const choice = appearancePanel(room(page)).getByRole("radiogroup", { name: "Reading position shows" });
    await expect(choice.getByRole("radio", { checked: true })).toHaveText("Book");
    await choice.getByRole("radio", { name: "Chapter" }).click();
    await expect(rail(page)).toHaveAttribute("data-scope", "chapter");
    await closeAppearance(room(page));
    await expect.poll(saved).toBe("chapter");
    // The same sentence, now a place in its chapter of 600: further down the rail, and said so.
    await expect(rail(page)).toHaveAttribute("aria-valuetext", /^.+, \d+% of the chapter\. Following the narration\.$/);
    expect(await chapterOf()).toBe(chapter);
    await expect.poll(share).toBeGreaterThan(0.015);
    expect(await share()).toBeLessThan(0.08);
    // One column, cut at the chapter's sentences: at this height every cut stands for a few of them.
    await expect(rail(page).locator(".text-rail-segment:visible")).toHaveCount(1);
    await expect(rail(page)).toHaveAttribute("data-step", /^(2|5|10)$/);
    expect(await rail(page).locator(".text-rail-segment:visible").evaluate((element) => getComputedStyle(element).backgroundImage)).toContain("linear-gradient");
    await expectRailBesideText(room(page));
    // A drag to the rail's foot is the chapter's last sentence, not the next chapter; the foot says the share of the chapter.
    const { x, y, column } = await thumbAt(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    // Pulled away, so the rail's height is the whole chapter.
    await page.mouse.move(x - AWAY, y, { steps: 2 });
    await page.mouse.move(x - AWAY, column.y + column.height * 0.5, { steps: 4 });
    await expect(room(page).locator(".reader-foot-place")).toHaveText(new RegExp(`^${chapter} · \\d+% of the chapter$`));
    await page.mouse.move(x - AWAY, column.y + column.height - 2, { steps: 4 });
    await page.mouse.up();
    await expect(rail(page)).toHaveAttribute("aria-valuetext", new RegExp(`^${chapter}, 100% of the chapter\\.`));
    // Away from the narration, which is in this chapter: its mark is on the chapter's rail, near the top.
    await expect(rail(page).locator(".text-rail-mark")).toBeVisible();
    // Home is the chapter's first sentence.
    await rail(page).focus();
    await page.keyboard.press("Home");
    await expect(rail(page)).toHaveAttribute("aria-valuetext", new RegExp(`^${chapter}, 0% of the chapter\\.`));
    // Settings › Playback lists the same choice, and Whole book puts the chapters back.
    await page.goto("/#settings/playback");
    const setting = page.getByRole("radiogroup", { name: "Reading position shows" });
    await expect(setting.getByRole("radio", { checked: true })).toHaveText("Current chapter");
    await setting.getByRole("radio", { name: "Whole book" }).click();
    await expect.poll(saved).toBe("book");
  } finally {
    // The appearance is the server's: later tests get the whole book again whatever happened here.
    const appearance = await (await page.request.get("/api/appearance")).json();
    if (appearance.reader.positionScope !== "book") await page.request.put("/api/appearance", { data: { ...appearance, reader: { ...appearance.reader, positionScope: "book" } } });
  }
});

test("the rail is a slider named Reading position: its keys and the wheel move the text as a move by hand", async ({ page }) => {
  const { manifest } = await openFollowing(page, `Rail keys ${randomUUID()}`);
  const slider = page.getByRole("slider", { name: "Reading position" });
  await expect(slider).toHaveAttribute("aria-valuetext", /^.+, \d+%\. Following the narration\.$/);
  const scroller = band(page).locator(".prepared-scroll");
  const top = () => scroller.evaluate((element) => element.scrollTop);
  // The wheel over the rail scrolls the text.
  const { x, y } = await thumbAt(page);
  await page.mouse.move(x, y + 200);
  let before = await top();
  await page.mouse.wheel(0, 400);
  await expect.poll(top).toBeGreaterThan(before + 100);
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  await slider.focus();
  // Down: a band further.
  before = await top();
  await page.keyboard.press("ArrowDown");
  await expect.poll(top).toBeGreaterThan(before + 100);
  // Page Down: the next chapter's first sentence at the top of the band.
  const place = await railPlace(page);
  await page.keyboard.press("PageDown");
  await expect.poll(async () => (await firstInView(page)) ?? "").toMatch(/^\d+:0$/);
  expect(await railPlace(page)).toBeGreaterThan(place);
  // End and Home: the book's ends.
  await page.keyboard.press("End");
  await expect.poll(() => railPlace(page)).toBeGreaterThan(0.99);
  await page.keyboard.press("Home");
  await expect.poll(async () => placeOf(manifest, (await firstInView(page)) ?? "29:0")).toBe(0);
  await expect.poll(() => railPlace(page)).toBe(0);
});

test("with Appearance's Margin at 8 the text's right margin is still the rail's column and the left stays 8", async ({ page }) => {
  await reader(page, { margin: 8 });
  await openFollowing(page, `Rail margin ${randomUUID()}`);
  const padding = await band(page).locator(".prepared-text").evaluate((text) => [getComputedStyle(text).paddingLeft, getComputedStyle(text).paddingRight]);
  expect(padding).toEqual(["8px", "24px"]);
  await expectRailBesideText(room(page));
});

test("a touch tap on the rail is the text's tap, which turns nothing in scroll mode; a touch that moves up or down takes the rail", async ({ page, browserName }) => {
  test.skip(!test.info().project.use.hasTouch, "a project without touch");
  await openFollowing(page, `Rail touch ${randomUUID()}`);
  const scroller = band(page).locator(".prepared-scroll");
  const top = () => scroller.evaluate((element) => element.scrollTop);
  const { x, column } = await thumbAt(page);
  const text = (await band(page).boundingBox())!;
  // In scroll mode a tap on the text turns nothing, on its right side either (#932: the edges turn pages in pages
  // mode only, and a single tap waits for nothing).
  await page.waitForTimeout(800);
  const before = await top();
  await page.touchscreen.tap(text.x + text.width * 0.9, text.y + text.height * 0.85);
  await page.waitForTimeout(800);
  expect(await top()).toBe(before);
  // A tap on the rail far below the thumb does the same, the text's tap: nothing moves and the place does not go to
  // the finger.
  const place = await railPlace(page);
  await page.touchscreen.tap(x, column.y + column.height * 0.85);
  await page.waitForTimeout(800);
  expect(await top()).toBe(before);
  expect(await railPlace(page)).toBeLessThan(place + 0.05);
  // A touch moved down the rail takes it, finely while it is on the rail; pulled away the place goes with the finger.
  const at = await thumbAt(page);
  await touchDrag(page, browserName, [[0, 0], [0, 4], [0, 12], [AWAY, 12], [AWAY, 60], [AWAY, 120], [AWAY, 180]].map(([left, down]) => ({ x: at.x - left!, y: at.y + down! })));
  await expect.poll(() => railPlace(page)).toBeGreaterThan(place + 0.15);
  await expect.poll(async () => Math.abs(placeOf(await manifestOfPage(page), (await firstInView(page)) ?? "0:0") - (await railPlace(page)))).toBeLessThan(1e-5);
});

/** The manifest of the book the reader shows, from its parts' addresses. */
async function manifestOfPage(page: Page): Promise<Manifest> {
  const address = await page.evaluate(() => performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => /\/api\/reader\/[^/]+\/prepared$/.test(new URL(name).pathname)));
  return (await (await page.request.get(address!)).json()) as Manifest;
}

/** The rail's drawn column reaches the band's top and its bottom: its first segment begins and its last ends there. */
async function expectRailToTheEnds(page: Page) {
  const ends = await band(page).evaluate((host) => {
    const box = host.getBoundingClientRect();
    const drawn = [...host.querySelectorAll<HTMLElement>(".text-rail-segment")].filter((element) => !element.hidden).map((element) => element.getBoundingClientRect());
    return { top: drawn[0]!.top - box.top, bottom: box.bottom - drawn.at(-1)!.bottom };
  });
  expect(ends.top, "the rail begins at the band's top").toBeCloseTo(0, 0);
  expect(ends.bottom, "the rail ends at the band's bottom").toBeCloseTo(0, 0);
}

test("on a desktop the head reads the held thumb's chapter and percent, and the rail runs the band's whole height", async ({ page }) => {
  test.skip(!!test.info().project.use.hasTouch, "a desktop: a project without touch");
  await page.setViewportSize({ width: 1280, height: 800 });
  await openFollowing(page, `Rail desktop ${randomUUID()}`);
  const head = room(page).locator(".reader-topbar-place");
  await expect(head).toBeVisible();
  const rest = await head.textContent();
  expect(rest).not.toMatch(/%$/);
  await expectRailToTheEnds(page);
  const { x, y, column } = await thumbAt(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - AWAY, y, { steps: 2 });
  await page.mouse.move(x - AWAY, column.y + column.height * 0.4, { steps: 4 });
  const held = await railPlace(page);
  await expect(head).toHaveText(new RegExp(`· ${Math.round(held * 100)}%$`));
  // Held and zoomed out or in, the rail still runs from the band's top to its bottom and stays beside the text.
  await expectRailToTheEnds(page);
  await expectRailBesideText(room(page));
  await page.mouse.up();
  await expect(rail(page)).not.toHaveAttribute("data-held", "");
  await expect(head).not.toHaveText(/%$/);
});

// ---- Pages mode (#803, #804): the same rail through the same seam ------------------------------------------------
/** Pages mode: the first sentence that starts on the page shown (the reader's place for the page). */
const firstOnPage = (page: Page) =>
  band(page).evaluate((host) => {
    const box = host.querySelector(".prepared-scroll")!.getBoundingClientRect();
    for (const span of host.querySelectorAll<HTMLElement>(".prepared-text [data-s]")) {
      const rect = [...span.getClientRects()].find((value) => value.width > 0 || value.height > 0);
      if (rect && rect.left >= box.left - 1 && rect.left < box.right - 1) return span.getAttribute("data-s")!;
    }
    return null;
  });
/** Pages mode: the thumb stands on the place of the page's first sentence. */
const expectThumbOnPage = (page: Page, manifest: Manifest) =>
  expect.poll(async () => {
    const first = await firstOnPage(page);
    return first ? Math.abs((await railPlace(page)) - placeOf(manifest, first)) : 1;
  }).toBeLessThan(1e-5);

test("in pages mode the thumb follows a page turned by hand; a drag shows the page of the place let go at and saves it as a turn does, never the audio; nothing over the text with Margin at 8", async ({ page }) => {
  await reader(page, { mode: "paginated", margin: 8 });
  const { ebook, manifest } = await openFollowing(page, `Rail pages ${randomUUID()}`);
  await expect(band(page)).toHaveAttribute("data-mode", "pages");
  // The right margin of the page is the rail's column whatever Margin is; the left is the reader's 8.
  const padding = await band(page).locator(".prepared-part").first().evaluate((part) => [getComputedStyle(part).paddingLeft, getComputedStyle(part).paddingRight]);
  expect(padding).toEqual(["8px", "24px"]);
  await expectTextUncovered(room(page));
  await expectRailToTheEnds(page);
  // A page turned by hand: following pauses and the thumb goes to the new page's first sentence.
  const opened = await firstOnPage(page);
  const text = (await band(page).boundingBox())!;
  // A tap on the band's outer 15% on the right (#932), left of the rail's grip.
  await page.mouse.click(text.x + text.width * 0.88, text.y + text.height / 2);
  await expect.poll(() => firstOnPage(page)).not.toBe(opened);
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  await expectThumbOnPage(page, manifest);
  await expectTextUncovered(room(page));
  const pause = page.getByRole("button", { name: /Pause narration/ }).first();
  if (await pause.isVisible()) await pause.click();
  await page.waitForTimeout(500);
  const audio = await audioState(page);
  const writes = progressWrites(page);
  // A drag, pulled away so the finger's travel is the whole book: the foot reads the thumb's place while it is held.
  const { x, y, column } = await thumbAt(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - AWAY, y, { steps: 2 });
  await page.mouse.move(x - AWAY, column.y + 10 + (column.height - 20) * 0.5, { steps: 6 });
  const held = await railPlace(page);
  await expect(room(page).locator(".reader-foot-place")).toHaveText(new RegExp(`· ${Math.round(held * 100)}%$`));
  await expectRailBesideText(room(page));
  await page.mouse.up();
  await expect(rail(page)).not.toHaveAttribute("data-held", "");
  // The page that holds the place let go at, its part loaded for it; the thumb on that page's first sentence.
  await expect.poll(async () => placeOf(manifest, (await firstOnPage(page)) ?? "0:0")).toBeGreaterThan(0.45);
  await expectThumbOnPage(page, manifest);
  expect(Math.abs((await railPlace(page)) - held)).toBeLessThan(0.01);
  await expect(band(page)).toHaveAttribute("data-view-resizes", "1");
  // Saved as a page turn saves it: the page's first sentence, as the reader's place.
  const saved = async () => (await (await page.request.get(`/api/reader/${ebook}/state`)).json()).checkpoint;
  await expect.poll(async () => (await saved())?.locator?.paragraphId, { timeout: 15000 }).toBe(await firstOnPage(page));
  expect((await saved()).origin).toBe("reading");
  await expect(rail(page).locator(".text-rail-mark")).toBeVisible();
  await expectTextUncovered(room(page));
  // The audio is where it was and as it was; no listening position was written.
  await page.waitForTimeout(1500);
  expect(await audioState(page)).toEqual(audio);
  expect(writes).toEqual([]);
});

test("in pages mode the rail's keys and the wheel over it turn the pages as a turn by hand", async ({ page }) => {
  await reader(page, { mode: "paginated" });
  const { manifest } = await openFollowing(page, `Rail pages keys ${randomUUID()}`);
  await expect(band(page)).toHaveAttribute("data-mode", "pages");
  const slider = page.getByRole("slider", { name: "Reading position" });
  // A turn of the wheel over the rail is a page on.
  const { x, y } = await thumbAt(page);
  await page.mouse.move(x, y + 200);
  let before = (await firstOnPage(page))!;
  await page.mouse.wheel(0, 100);
  await expect.poll(() => firstOnPage(page)).not.toBe(before);
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  await page.waitForTimeout(600);
  const once = (await firstOnPage(page))!;
  expect(placeOf(manifest, once)).toBeGreaterThan(placeOf(manifest, before));
  await expectThumbOnPage(page, manifest);
  // Back up with the wheel: the page before, exactly.
  await page.mouse.wheel(0, -100);
  await expect.poll(() => firstOnPage(page)).toBe(before);
  // Down: the next page.
  await slider.focus();
  await page.waitForTimeout(400);
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => firstOnPage(page)).toBe(once);
  await expectThumbOnPage(page, manifest);
  // Page Down: the page of the next chapter's first sentence.
  before = once;
  const place = await railPlace(page);
  await page.keyboard.press("PageDown");
  await expect.poll(() => railPlace(page)).toBeGreaterThan(place);
  await expectThumbOnPage(page, manifest);
  // End and Home: the book's last page and its first.
  await page.keyboard.press("End");
  await expect.poll(() => railPlace(page)).toBeGreaterThan(0.99);
  await page.keyboard.press("Home");
  await expect.poll(async () => placeOf(manifest, (await firstOnPage(page)) ?? "29:0")).toBe(0);
  await expect.poll(() => railPlace(page)).toBe(0);
  await expectTextUncovered(room(page));
});

// Pictures for the owner's check (#804): saved to artifacts/rail-804 when SONDER_RAIL_PICTURES is set.
for (const [preset, positionScope] of [["forest", "book"], ["light", "book"], ["contrast", "book"], ["forest", "chapter"], ["light", "chapter"]] as const)
  for (const [device, size] of [["phone", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 800 }]] as const)
    test(`pictures of the rail at rest, away, held on the rail (zoomed in) and held pulled away: ${device}, ${preset}, of the ${positionScope === "book" ? "whole book" : "chapter"}`, async ({ page, browser }) => {
      test.skip(!process.env.SONDER_RAIL_PICTURES, "pictures only when asked for");
      mkdirSync("artifacts/rail-804", { recursive: true });
      const now = await (await page.request.get("/api/appearance")).json();
      await page.request.put("/api/appearance", { data: { ...now, preset, reader: { ...now.reader, positionScope } } });
      const context = await browser.newContext({ viewport: size, serviceWorkers: "block" });
      const shown = await context.newPage();
      try {
        await openFollowing(shown, `Rail pictures ${preset} ${device} ${randomUUID()}`);
        const shot = (name: string) => shown.screenshot({ path: `artifacts/rail-804/${device}-${preset}-${positionScope === "chapter" ? "chapter-" : ""}${name}.png` });
        await shot("following");
        const { x, y, column } = await thumbAt(shown);
        await shown.mouse.move(x, y);
        await shown.mouse.down();
        await shown.mouse.move(x - AWAY, y, { steps: 3 });
        await shown.mouse.move(x - AWAY, column.y + column.height * 0.45, { steps: 6 });
        await shown.waitForTimeout(500);
        await shot("held-away");
        await shown.mouse.move(x, column.y + column.height * 0.45, { steps: 6 });
        await shown.mouse.move(x, column.y + column.height * 0.45 + 40, { steps: 4 });
        await shown.waitForTimeout(300);
        await shot("held-zoomed");
        await shown.mouse.up();
        await shown.waitForTimeout(1200);
        await shot("away");
        await expectTextUncovered(room(shown));
      } finally {
        await context.close();
      }
    });
