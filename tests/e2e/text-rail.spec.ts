// @projects mobile-chrome, mobile-firefox, webkit-iphone-now-playing
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { READER_WAIT_MS } from "./timing";
import { gotoRead } from "./read-face";
import { expectRailBesideText } from "./reader-bands";
import { tapHead } from "./reader-controls";
import { reader, installRail, longBook, narrateAt, placeOf, room, band, rail, railPlace, firstInView, thumbAt, progressWrites, AWAY, audioState, openFollowing } from "./text-rail-book";
// The text position rail of the reader (#804; boards RailB, RailBDrag, RailBZoom, RailTry): the thumb follows the
// place in view, a drag moves the text as a move by hand does and never the audio, a touch takes the rail only once it
// moves up or down, the zoom on the rail that eases out as the finger is pulled away, parts asked for only at rests,
// and nothing over the text. Scroll mode here; the chapter's rail, the keys, the desktop and pages mode (#803) are in
// text-rail-modes.spec.ts.
test.use({ serviceWorkers: "block" });
installRail(test);

test("the thumb follows a hand scroll and stands on the place of the first sentence in view", async ({ page }) => {
  const { manifest } = await openFollowing(page, `Rail follows ${randomUUID()}`);
  const text = (await band(page).boundingBox())!;
  await page.mouse.move(text.x + text.width / 2, text.y + text.height / 2);
  await page.waitForTimeout(1500);
  await page.mouse.wheel(0, 3000);
  // Paged away by the hand scroll: the thumb is the text's colour.
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  await expect.poll(async () => {
    const first = await firstInView(page);
    return first ? Math.abs((await railPlace(page)) - placeOf(manifest, first)) : 1;
  }).toBeLessThan(1e-5);
  // The thumb is drawn at that place: the rail's top is the first sentence, its bottom the last.
  const { y, column } = await thumbAt(page);
  expect(Math.abs((y - column.y - 10) / (column.height - 20) - (await railPlace(page)))).toBeLessThan(0.01);
  await expectRailBesideText(room(page));
});

test("a mouse drag moves the text and the saved reading place, never the audio, and writes no listening progress", async ({ page }) => {
  const { ebook, manifest } = await openFollowing(page, `Rail drag ${randomUUID()}`);
  const pause = page.getByRole("button", { name: /Pause narration/ }).first();
  if (await pause.isVisible()) await pause.click();
  await page.waitForTimeout(500);
  const audio = await audioState(page);
  const writes = progressWrites(page);
  const before = await firstInView(page);
  const { x, y } = await thumbAt(page);
  // Picked up where it is: the place does not jump.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect(rail(page)).toHaveAttribute("data-held", "");
  expect(await firstInView(page)).toBe(before);
  await page.mouse.move(x, y + 12, { steps: 3 });
  await page.mouse.move(x, y + 24, { steps: 3 });
  // Held: the foot reads the thumb's chapter and percent.
  const held = await railPlace(page);
  await expect(room(page).locator(".reader-foot-place")).toHaveText(new RegExp(`· ${Math.round(held * 100)}%$`));
  await expectRailBesideText(room(page));
  await page.mouse.up();
  await expect(rail(page)).not.toHaveAttribute("data-held", "");
  // The rail lays nothing out again: the band was sized once, when the book opened.
  await expect(band(page)).toHaveAttribute("data-view-resizes", "1");
  // The text moved under the thumb, and following paused as for a scroll by hand.
  await expect.poll(() => firstInView(page)).not.toBe(before);
  await expect(rail(page).locator(".text-rail-mark")).toBeVisible();
  // The place the thumb was let go at is the place saved.
  const saved = async () => (await (await page.request.get(`/api/reader/${ebook}/state`)).json()).checkpoint;
  await expect.poll(async () => (await saved())?.origin, { timeout: 15000 }).toBe("reading");
  const released = await railPlace(page);
  await expect.poll(async () => Math.abs(placeOf(manifest, (await saved()).locator.paragraphId) - released), { timeout: 15000 }).toBeLessThan(1e-5);
  expect(placeOf(manifest, (await firstInView(page))!)).toBeCloseTo(released, 5);
  // The audio is where it was and as it was; no listening position was written.
  await page.waitForTimeout(1500);
  expect(await audioState(page)).toEqual(audio);
  expect(writes).toEqual([]);
});

test("a click on the rail moves the page there; away shows the narration mark; Back to narration brings the accent thumb back", async ({ page }) => {
  const { manifest, narrated } = await openFollowing(page, `Rail away ${randomUUID()}`);
  await expect(rail(page).locator(".text-rail-mark")).toBeHidden();
  await expectRailBesideText(room(page));
  const { x, column } = await thumbAt(page);
  await page.mouse.click(x, column.y + 10 + (column.height - 20) * 0.6);
  await expect.poll(async () => placeOf(manifest, (await firstInView(page)) ?? "0:0")).toBeGreaterThan(0.55);
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  const mark = rail(page).locator(".text-rail-mark");
  await expect(mark).toBeVisible();
  // The mark stands at the narrated sentence's place.
  const box = (await mark.boundingBox())!;
  expect(Math.abs((box.y + box.height / 2 - column.y - 10) / (column.height - 20) - placeOf(manifest, narrated))).toBeLessThan(0.01);
  await expect(rail(page)).toHaveAttribute("aria-valuetext", /^.+, \d+%\. The narration is in .+\.$/);
  await expectRailBesideText(room(page));
  // Back to narration, as from the foot.
  // The controls show on a tap on the head (#932).
  if (!(await page.getByRole("button", { name: "Back to narration" }).isVisible())) await tapHead(page, room(page));
  await page.getByRole("button", { name: "Back to narration" }).click();
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "accent");
  await expect(mark).toBeHidden();
  await expect(rail(page)).toHaveAttribute("aria-valuetext", /Following the narration\.$/);
});

test("synced to a recording, the rail is cut at the recording's chapters, not at the book's contents (#957)", async ({ page }) => {
  const opened = await longBook(page, `Rail audio chapters ${randomUUID()}`);
  const read = opened.map.intervals.slice().sort((a: any, b: any) => a.start - b.start);
  // The recording's two chapters: the second begins just before the 100th mapped sentence is read.
  const second = read[100];
  const chapters = [{ title: "Opening", start: 0 }, { title: "Second reading", start: Math.round((second.start - 0.05) * 1000) / 1000 }];
  expect((await page.request.put(`/api/recordings/${opened.book.recordingId}/chapters`, { data: { chapters } })).ok()).toBe(true);
  await narrateAt(page, opened.book, read[20].start + 0.5);
  await gotoRead(page, opened.ebook);
  await expect(room(page)).toHaveAttribute("data-current-passage", read[20].paragraphId, { timeout: READER_WAIT_MS.followHighlight });
  // The narration reaches into the book's first chapter only: the rail shows the recording's two chapters there, and
  // the book's own twenty-nine after it (and its text before the first, if any).
  const lead = placeOf(opened.manifest, `${read[0].section}:0`) > 0 ? 1 : 0;
  await expect(rail(page).locator(".text-rail-segment")).toHaveCount(lead + 2 + 29);
  const slider = page.getByRole("slider", { name: "Reading position" });
  await expect(slider).toHaveAttribute("aria-valuetext", /^Opening, \d+%\. Following the narration\.$/);
  // Page Down: the next chapter of the recording. It begins inside a paragraph (the fixture's are six sentences), so
  // its first line holds the end of the sentence before it, which is the place in view.
  await slider.focus();
  await page.keyboard.press("PageDown");
  const start = placeOf(opened.manifest, second.paragraphId);
  const one = 1 / (opened.manifest.sentences - 1);
  const shown = async () => placeOf(opened.manifest, (await firstInView(page)) ?? "0:0");
  await expect.poll(async () => start - (await shown())).toBeLessThan(1.5 * one);
  // The sentence before the chapter is the place in view, and once the text has settled the thumb stands on it.
  expect(start - (await shown())).toBeGreaterThan(0);
  await expect.poll(async () => Math.abs((await railPlace(page)) - (await shown()))).toBeLessThan(1e-5);
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  // The rail's words are still the chapter's that was asked for.
  await expect(slider).toHaveAttribute("aria-valuetext", /^Second reading, \d+%\. The narration is in Opening\.$/);
  // Page Down again counts from the chapter shown, not from that sentence: the book's own second chapter is next.
  await page.keyboard.press("PageDown");
  const next = `${read[0].section + 1}:0`;
  await expect.poll(async () => (await firstInView(page)) ?? "").toBe(next);
  // Page Up: the start of the chapter before, twice.
  await page.keyboard.press("PageUp");
  await expect.poll(async () => Math.abs(start - (await shown()))).toBeLessThan(1.5 * one);
  await expect(slider).toHaveAttribute("aria-valuetext", /^Second reading, \d+%\. The narration is in Opening\.$/);
  await page.keyboard.press("PageUp");
  await expect.poll(shown).toBe(placeOf(opened.manifest, `${read[0].section}:0`));
  await expect(slider).toHaveAttribute("aria-valuetext", /^Opening, \d+%\. The narration is in Opening\.$/);
});

test("a place chosen on the rail in the moment after a jump of ours is the reader's: following pauses and the place is saved", async ({ page }) => {
  // Opened and at once: the opening's displays have not settled, and a move the view reports by itself would count
  // as theirs. A place chosen on the rail is a navigation, as a page turn by hand is. (On a slow host the key may
  // come after that moment; the rule it then checks is the plain one.)
  const { ebook, manifest } = await openFollowing(page, `Rail in a jump ${randomUUID()}`, false);
  const before = await firstInView(page);
  await rail(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "text");
  await expect(rail(page).locator(".text-rail-mark")).toBeVisible();
  await expect(rail(page)).toHaveAttribute("aria-valuetext", /^.+, \d+%\. The narration is in .+\.$/);
  await expect.poll(() => firstInView(page)).not.toBe(before);
  // Saved as the reader's place.
  const saved = async () => (await (await page.request.get(`/api/reader/${ebook}/state`)).json()).checkpoint;
  await expect.poll(async () => (await saved())?.origin, { timeout: 15000 }).toBe("reading");
  await expect.poll(async () => (await saved()).locator.paragraphId, { timeout: 15000 }).toBe(await firstInView(page));
});

test("a press and release on the thumb moves nothing: the text, the following and the place stay as they are", async ({ page }) => {
  await openFollowing(page, `Rail still ${randomUUID()}`);
  const top = () => band(page).locator(".prepared-scroll").evaluate((element) => element.scrollTop);
  const press = async () => {
    const { x, y } = await thumbAt(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await expect(rail(page)).toHaveAttribute("data-held", "");
    await page.mouse.up();
    await expect(rail(page)).not.toHaveAttribute("data-held", "");
    await page.waitForTimeout(400);
  };
  // Following: the text stays where it is, and so does the following.
  let before = await top();
  await press();
  expect(await top()).toBe(before);
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "accent");
  await expect(rail(page).locator(".text-rail-mark")).toBeHidden();
  // Scrolled by hand into the middle of a line: the first sentence in view began above the band. A press on the
  // thumb does not bring its first line back to the band's top, however often.
  const text = (await band(page).boundingBox())!;
  await page.mouse.move(text.x + text.width / 2, text.y + text.height / 2);
  await page.mouse.wheel(0, 137);
  await expect.poll(top).toBeGreaterThan(before + 100);
  await page.waitForTimeout(800);
  before = await top();
  const place = await railPlace(page);
  const first = await firstInView(page);
  await press();
  await press();
  expect(await top()).toBe(before);
  expect(await railPlace(page)).toBe(place);
  expect(await firstInView(page)).toBe(first);
});

test("on the rail the thumb is zoomed in and moves by an eighth of the finger's travel; pulled 100 px away it is the whole book again", async ({ page }) => {
  await openFollowing(page, `Rail zoom ${randomUUID()}`);
  const { x, column } = await thumbAt(page);
  const middle = column.y + column.height / 2;
  // A click on the rail goes to the place the rail at rest shows there, zoomed in or not.
  await page.mouse.click(x, middle);
  await expect.poll(() => railPlace(page)).toBeCloseTo(0.5, 2);
  await page.waitForTimeout(400);
  // On the rail: zoomed in, with the overview. From the middle, 80 px down.
  const start = await railPlace(page);
  const at = await thumbAt(page);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await expect(rail(page)).toHaveAttribute("data-zoomed", "");
  await expect(rail(page).locator(".text-rail-overview")).toBeVisible();
  await expectRailBesideText(room(page));
  await page.mouse.move(at.x, at.y + 80, { steps: 4 });
  const onRail = (await railPlace(page)) - start;
  await page.mouse.up();
  await expect(rail(page)).not.toHaveAttribute("data-zoomed", "");
  await page.waitForTimeout(400);
  // Pulled away to the left of the rail: nothing is zoomed, and the same 80 px are 80 px of the whole rail.
  const again = await railPlace(page);
  const next = await thumbAt(page);
  await page.mouse.move(next.x, next.y);
  await page.mouse.down();
  await page.mouse.move(next.x - AWAY, next.y, { steps: 4 });
  await expect(rail(page)).not.toHaveAttribute("data-zoomed", "");
  await expect(rail(page).locator(".text-rail-overview")).toBeHidden();
  await expectRailBesideText(room(page));
  await page.mouse.move(next.x - AWAY, next.y + 80, { steps: 4 });
  const away = (await railPlace(page)) - again;
  await page.mouse.up();
  expect(away).toBeGreaterThan(0.05);
  expect(Math.abs(away - 80 / (column.height - 20))).toBeLessThan(0.01);
  expect(Math.abs(onRail / away - 1 / 8)).toBeLessThan(0.02);
});
