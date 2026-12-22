// The Lookup card (#936; boards ReaderLookupCard, ReaderLookupFallback,
// ReaderSelectAction, DesktopReaderLookup; ADR 0019 amended 2026-12-01). A long press on a word opens the
// card docked under the text on a phone (at most 480 high, in the foot's place) with the word marked in a neutral wash
// and kept in view; a phrase dragged over puts Look up in the foot; on a desktop the card is the panel beside the
// text and a two-page spread narrows to one page. In every state nothing is drawn over the text. The narration plays
// on while the card is open, and its passage links move the reader only.
import { test, expect, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { expectRailBesideText, expectTextUncovered, intersects, type Box } from "./reader-bands";
import { gotoRead } from "./read-face";
import { openRead } from "./now-playing";

test.use({ serviceWorkers: "block" });
const imported: string[] = [];
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const id of imported.splice(0)) await page.request.delete(`/api/library/${id}`);
});

// Chapter one: ten paragraphs that each name Katia, so a Katia stands low on the first page; the old lantern in the
// first, second and fourth; the smoke curtain in the first. Chapter two names both again.
const paragraph = (index: number) =>
  `<p>Katia walked along road number ${index + 1} past the quiet fields and the old stone walls. The wind came over the hills and pulled at her coat as she went on.${
    index === 0 ? " The smoke curtain rose over the town as the bells rang. The old lantern swung from the hook above the door." : index === 1 ? " She lit the old lantern by the well." : index === 3 ? " The old lantern went out in the rain." : ""
  }</p>`;
const CHAPTER_ONE = Array.from({ length: 10 }, (_, index) => paragraph(index)).join("");
const CHAPTER_TWO = "<p>Katia came to the river at last. The old lantern hung from the ferry's post. The smoke curtain was gone.</p>";

type Sentence = { id: string; text: string; ordinal: number; section: number };
type Fixture = { title: string; ebook: string; book: { id: string; recordingId: string; tracks: { id: string; duration: number }[] }; sentences: Sentence[]; sections: { index: number; title: string; startOrdinal: number; endOrdinal: number }[] };

/** The suite's audio with the fixture EPUB (no reading sync: nothing here needs the narrated sentence). */
async function fixture(page: Page, name: string): Promise<Fixture> {
  const title = `${name} ${randomUUID().slice(0, 8)}`;
  const response = await page.request.post("/api/import", { multipart: { title, author: "Lookup QA", file: { name: "Narration.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  imported.push(id);
  const book = (await (await page.request.get("/api/books")).json()).find((entry: { id: string }) => entry.id === id);
  const uploaded = await page.request.post(`/api/ebooks/import?workId=${book.workId}`, { multipart: { file: { name: "Lookup.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title, bodies: [CHAPTER_ONE, CHAPTER_TWO] }) } } });
  expect(uploaded.ok()).toBe(true);
  const ebook = (await uploaded.json()).id as string;
  const manifest = await (await page.request.get(`/api/reader/${ebook}`)).json();
  const sentences: Sentence[] = [];
  const sections: Fixture["sections"] = [];
  for (const section of manifest.sections as { index: number; title: string; paragraphs: { id: string; text: string }[] }[]) {
    const start = sentences.length;
    for (const sentence of section.paragraphs) sentences.push({ id: sentence.id, text: sentence.text, ordinal: sentences.length, section: section.index });
    if (sentences.length > start) sections.push({ index: section.index, title: section.title, startOrdinal: start, endOrdinal: sentences.length - 1 });
  }
  return { title, ebook, book, sentences, sections };
}
const find = (fixture: Fixture, start: string, from = 0) => {
  const sentence = fixture.sentences.slice(from).find((item) => item.text.trim().startsWith(start));
  expect(sentence, start).toBeTruthy();
  return sentence!;
};

const roomOf = (page: Page) => page.locator(".reader-room.inline-reader");
const card = (room: Locator) => room.getByRole("region", { name: "Look up", exact: true });
const box = async (locator: Locator): Promise<Box> => {
  const value = await locator.boundingBox();
  expect(value, `a box for ${locator}`).toBeTruthy();
  return value!;
};

/**
 * Where a word is drawn in the text band: the centre of an occurrence fully inside the band (and clear of the rail's
 * column), the lowest one when asked, with its sentence.
 */
async function wordPoint(room: Locator, word: string, which: "first" | "lowest" = "first", after = "") {
  const point = await room.locator(".reader-viewport").evaluate((host, { word, which, after }) => {
    const band = host.getBoundingClientRect();
    const found: { x: number; y: number; left: number; right: number; sentence: string | null }[] = [];
    const walker = document.createTreeWalker(host.querySelector(".prepared-text")!, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const sentence = node.parentElement?.closest("[data-s]");
      if (after && !sentence?.textContent?.includes(after)) continue;
      for (const match of node.textContent!.matchAll(new RegExp(`\\b${word}\\b`, "g"))) {
        const range = document.createRange();
        range.setStart(node, match.index!);
        range.setEnd(node, match.index! + word.length);
        const rect = [...range.getClientRects()].find((value) => value.width > 0);
        if (!rect || rect.left < band.left || rect.right > band.right - 32 || rect.top < band.top || rect.bottom > band.bottom) continue;
        found.push({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, right: rect.right, sentence: sentence?.getAttribute("data-s") ?? null });
      }
    }
    found.sort((a, b) => a.y - b.y || a.x - b.x);
    return (which === "lowest" ? found.at(-1) : found[0]) ?? null;
  }, { word, which, after });
  expect(point, `"${word}" is drawn in the band`).not.toBeNull();
  return point!;
}
/** A press held on a point, past the reader's 550 ms, without moving. */
async function longPress(page: Page, point: { x: number; y: number }) {
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.waitForTimeout(800);
  await page.mouse.up();
}
/** The text band and the mark are the same twice, 300 ms apart: the band is laid out after the card docked or closed. */
async function settled(room: Locator) {
  let previous = "";
  await expect.poll(async () => {
    const now = await room.locator(".reader-viewport").evaluate((host) => {
      const band = host.getBoundingClientRect();
      const mark = host.querySelector(".sonder-lookup")?.getBoundingClientRect();
      return JSON.stringify([host.getAttribute("data-view-resizes"), host.getAttribute("data-spread"), band.top, band.height, band.width, mark?.left, mark?.top]);
    });
    const same = now === previous;
    previous = now;
    return same;
  }, { intervals: [300], timeout: 10_000 }).toBe(true);
}
/** The looked-up word's mark: neutral, never the narration's accent, and drawn inside the text band. */
async function expectMarkInBand(room: Locator, word: string) {
  const mark = room.locator(".reader-viewport .sonder-lookup");
  await expect(mark.first()).toBeVisible();
  expect((await mark.allTextContents()).join("")).toBe(word);
  // The wash is the text's own colour, as a probe beside it with that wash draws it, and not the accent's.
  const look = await mark.first().evaluate((element) => {
    const probe = (background: string) => {
      const span = document.createElement("span");
      span.style.background = background;
      element.after(span);
      const value = getComputedStyle(span).backgroundColor;
      span.remove();
      return value;
    };
    return {
      background: getComputedStyle(element).backgroundColor,
      neutral: probe("color-mix(in srgb, currentColor 24%, transparent)"),
      accent: probe("color-mix(in srgb, var(--accent) 24%, transparent)"),
      follow: element.classList.contains("sonder-follow"),
    };
  });
  expect(look.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(look.background).toBe(look.neutral);
  expect(look.background).not.toBe(look.accent);
  expect(look.follow).toBe(false);
  const band = await box(room.locator(".reader-viewport"));
  const drawn = await box(mark.first());
  expect(drawn.y >= band.y - 0.5 && drawn.y + drawn.height <= band.y + band.height + 0.5 && drawn.x >= band.x - 0.5 && drawn.x + drawn.width <= band.x + band.width + 0.5, `the mark ${JSON.stringify(drawn)} is in the band ${JSON.stringify(band)}`).toBe(true);
  return drawn;
}
/**
 * The docked card (a phone, ADR 0019): in the dock row in the foot's place, at most 480 high, the foot gone; the head
 * and the card intersect no part of the text band, the card stands under it, and the rail stays beside the text.
 */
async function expectDocked(room: Locator, panel: Locator = card(room)) {
  const docked = await box(panel);
  expect(docked.height).toBeLessThanOrEqual(480.5);
  await expect(room.locator(".reader-player")).toBeHidden();
  await expect(room.locator(".reader-dock > .reader-lookup")).toHaveCount(1);
  const head = await box(room.locator(".reader-head"));
  const text = await box(room.locator(".reader-viewport"));
  for (const [name, value] of Object.entries({ head, card: docked }))
    expect(intersects(value, text), `${name} ${JSON.stringify(value)} intersects the text ${JSON.stringify(text)}`).toBe(false);
  expect(docked.y).toBeGreaterThanOrEqual(text.y + text.height - 0.5);
  if (await room.locator(".text-rail").count()) await expectRailBesideText(room);
  return docked;
}

/** Drags over a phrase with the mouse, from the first word's first letter to the last word's last. */
async function dragOver(page: Page, from: { left: number; y: number }, to: { right: number; y: number }) {
  await page.mouse.move(from.left + 1, from.y);
  await page.mouse.down();
  await page.mouse.move((from.left + to.right) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.right - 1, to.y, { steps: 4 });
  await page.mouse.up();
}
/** Nothing over the text (ADR 0019, the shared rule) and, on a phone, the card docked under it. */
async function expectUncovered(room: Locator, panel?: Locator) {
  await settled(room);
  await expectTextUncovered(room);
  if (panel) return expectDocked(room, panel);
}

test("a long press docks the Lookup card under the text with the word marked and in view", { tag: "@smoke" }, async ({ page }) => {
  const book = await fixture(page, "Lookup phone");
  await gotoRead(page, book.ebook);
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await settled(room);

  // The lowest Katia on the page: it would be under the card if the text were not kept in view.
  const band = await box(room.locator(".reader-viewport"));
  const low = await wordPoint(room, "Katia", "lowest");
  expect(low.y, "the pressed word is in the lower part of the band").toBeGreaterThan(band.y + band.height * 0.55);
  await longPress(page, low);
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  const docked = (await expectUncovered(room, lookup))!;
  const mark = await expectMarkInBand(room, "Katia");
  expect(mark.y + mark.height, "the word stays above the card").toBeLessThanOrEqual(docked.y + 0.5);

  // Close: the foot is back, the mark gone.
  await card(room).getByRole("button", { name: "Close", exact: true }).click();
  await expect(card(room)).toHaveCount(0);
  await expect(room.locator(".reader-player")).toBeVisible();
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveCount(0);
  await expectUncovered(room);
});

test("a phrase dragged over puts Look up in the foot, and its card lists earlier mentions before the selection", { tag: "@smoke" }, async ({ page }) => {
  const book = await fixture(page, "Lookup phrase");
  const reached = find(book, "The old lantern went out");
  const progress = await page.request.put(`/api/reader/${book.ebook}/progress`, {
    data: {
      locator: { paragraphId: reached.id, section: reached.section, progression: 0 },
      baseRevision: 0,
      eventId: `lookup-phrase-${randomUUID()}`,
      deviceId: "lookup-e2e-device",
      updatedAt: Date.now(),
    },
  });
  expect(progress.ok()).toBe(true);
  await gotoRead(page, book.ebook);
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await settled(room);
  await dragOver(page, await wordPoint(room, "old", "first", "went out"), await wordPoint(room, "lantern", "first", "went out"));
  const bar = room.locator(".reader-player .reader-foot-select");
  await expect(bar.getByRole("status")).toHaveText("“old lantern”");
  const lookUp = bar.getByRole("button", { name: "Look up", exact: true });
  await expect(lookUp).toBeVisible();
  // The bar is the foot's own: inside its box, and nothing of the app's floats over the prose.
  const foot = await box(room.locator(".reader-player"));
  const drawn = await box(bar);
  expect(drawn.y >= foot.y - 0.5 && drawn.y + drawn.height <= foot.y + foot.height + 0.5).toBe(true);
  await expect(page.locator(".reader-viewport [role='toolbar'], .reader-viewport button")).toHaveCount(0);
  await expectUncovered(room);

  await lookUp.click();
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "old lantern", exact: true })).toBeVisible();
  await expect(lookup.getByRole("heading", { name: "Earlier mentions in this book", exact: true })).toBeVisible();
  await expect(bar).toHaveCount(0);
  expect(await page.evaluate(() => document.getSelection()?.toString() ?? "")).toBe("");
  const mentions = lookup.getByRole("list", { name: "Earlier mentions in this book" }).getByRole("listitem");
  await expect(mentions).toHaveCount(2);
  await expect(mentions.nth(0)).toContainText("She lit the old lantern");
  await expect(mentions.nth(1)).toContainText("The old lantern swung from the hook above the door.");
  for (const later of ["went out in the rain", "ferry"]) await expect(lookup).not.toContainText(later);
  await expect(lookup).not.toContainText(/last seen/i);
  await expectUncovered(room, lookup);
  await expectMarkInBand(room, "old lantern");
});

test("a kept ebook lists only earlier literal mentions offline", { tag: "@smoke" }, async ({ page, context }) => {
  const title = `Offline lookup ${randomUUID()}`;
  const buffer = await readerFixture({ title, bodies: [
    "<p>The old lantern swung from the hook above the door.</p><p>She lit the lantern by the well.</p>",
    "<p>The lantern went out in the rain.</p>",
  ] });
  const upload = await page.request.post("/api/ebooks/import", {
    multipart: { file: { name: title + ".epub", mimeType: "application/epub+zip", buffer } },
  });
  expect(upload.ok()).toBe(true);
  const ebook = (await upload.json()).id;
  const { workId } = await (await page.request.get(`/api/reader/${ebook}`)).json();
  try {
    await page.goto(`/#book/${encodeURIComponent(workId)}`);
    const region = page.getByRole("region", { name: "Book", exact: true });
    await region.getByRole("switch", { name: "Keep on this device", exact: true }).click();
    await expect(region.locator("#book-keep-line")).toHaveText(/^Ebook · \d+ KB$/, { timeout: 15_000 });
    await context.setOffline(true);
    await page.evaluate((id) => { location.hash = "#read/" + encodeURIComponent(id); }, workId);
    const room = roomOf(page);
    await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
    await settled(room);
    await longPress(page, await wordPoint(room, "lantern", "first", "by the well"));
    const lookup = room.locator(".reader-lookup");
    await expect(lookup.getByRole("heading", { name: "lantern", exact: true })).toBeVisible();
    const mentions = lookup.getByRole("list", { name: "Earlier mentions in this book" }).getByRole("listitem");
    await expect(mentions).toHaveCount(1);
    await expect(mentions).toContainText(["The old lantern swung from the hook above the door."]);
    await expect(lookup).not.toContainText("went out in the rain");
  } finally {
    await context.setOffline(false);
    await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`);
  }
});

test("touch double-tap never opens text selection, and touch hold-and-drag looks up multi-word phrases (#949)", { tag: "@smoke" }, async ({ page }) => {
  const book = await fixture(page, "Lookup touch phrase");
  await gotoRead(page, book.ebook);
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await settled(room);

  // Pick a word in the middle 70% of the band (never the outer 15% edge turn zones).
  const scroller = room.locator(".reader-viewport .prepared-scroll");
  const road = await wordPoint(room, "road", "first", "number 1");
  const dispatchTouch = (type: "pointerdown" | "pointermove" | "pointerup", x: number, y: number, pointerId = 11) =>
    scroller.dispatchEvent(type, { pointerType: "touch", pointerId, isPrimary: true, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y });

  // Touch double-tap: triggers Listen from here (no-map alert), prevents touch selectstart, and leaves no Look up bar.
  await dispatchTouch("pointerdown", road.x, road.y, 10);
  await dispatchTouch("pointerup", road.x, road.y, 10);
  await dispatchTouch("pointerdown", road.x, road.y, 10);
  const selectPrevented = await scroller.evaluate((el) => {
    const ev = new Event("selectstart", { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(selectPrevented).toBe(true);
  await dispatchTouch("pointerup", road.x, road.y, 10);
  // Either auto-alignment finished ("Listening from here") or has not yet ("Prepare a matching audiobook map...").
  await expect(room.locator(".reader-player .reader-message")).toContainText(/Listening from here|Prepare a matching audiobook map/);
  await expect(room.locator(".reader-player .reader-foot-select")).toHaveCount(0);
  expect(await page.evaluate(() => document.getSelection()?.toString() ?? "")).toBe("");

  // Desktop mouse double-click in the middle also triggers Listen with zero stray selection or Look up bar.
  await page.mouse.click(road.x, road.y, { clickCount: 2 });
  await expect(room.locator(".reader-player .reader-foot-select")).toHaveCount(0);
  expect(await page.evaluate(() => document.getSelection()?.toString() ?? "")).toBe("");

  // Touch hold on "old" immediately highlights it, dragging across the space to "lantern" highlights "old lantern"
  // without creating a native browser selection, and lifting puts Look up in the foot.
  const oldWord = await wordPoint(room, "old", "first", "swung");
  const lanternWord = await wordPoint(room, "lantern", "first", "swung");
  await dispatchTouch("pointerdown", oldWord.x, oldWord.y);
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveText("old");
  await dispatchTouch("pointermove", (oldWord.right + lanternWord.left) / 2, oldWord.y);
  await dispatchTouch("pointermove", lanternWord.x, lanternWord.y);
  expect((await room.locator(".reader-viewport .sonder-lookup").allTextContents()).join("")).toBe("old lantern");
  expect(await page.evaluate(() => document.getSelection()?.toString() ?? "")).toBe("");
  await dispatchTouch("pointerup", lanternWord.x, lanternWord.y);

  const bar = room.locator(".reader-player .reader-foot-select");
  await expect(bar.getByRole("status")).toHaveText("“old lantern”");
  // Tapping back into prose dismisses the highlight and Look up bar cleanly.
  await dispatchTouch("pointerdown", road.x, road.y, 12);
  await dispatchTouch("pointerup", road.x, road.y, 12);
  await expect(bar).toHaveCount(0);
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveCount(0);

  // Hold-drag "old lantern" again and tap Look up to open its card.
  await dispatchTouch("pointerdown", oldWord.x, oldWord.y, 13);
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveText("old");
  await dispatchTouch("pointermove", lanternWord.x, lanternWord.y, 13);
  await dispatchTouch("pointerup", lanternWord.x, lanternWord.y, 13);
  await expect(bar.getByRole("status")).toHaveText("“old lantern”");
  await bar.getByRole("button", { name: "Look up", exact: true }).click();
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "old lantern", exact: true })).toBeVisible();
  await expectUncovered(room, lookup);
  await expectMarkInBand(room, "old lantern");

  // While the Lookup card is open, hold-dragging another multi-word phrase ("smoke curtain") switches the card to it.
  const smokeWord = await wordPoint(room, "smoke", "first", "curtain");
  const curtainWord = await wordPoint(room, "curtain", "first", "smoke");
  await dispatchTouch("pointerdown", smokeWord.x, smokeWord.y, 14);
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveText("smoke");
  await dispatchTouch("pointermove", curtainWord.x, curtainWord.y, 14);
  await dispatchTouch("pointerup", curtainWord.x, curtainWord.y, 14);
  await expect(lookup.getByRole("heading", { name: "smoke curtain", exact: true })).toBeVisible();
  await expectMarkInBand(room, "smoke curtain");
});

test("narration plays on while the card is open, and its passage links move the reader without seeking or pausing", async ({ page }) => {
  await page.addInitScript(() => {
    const elements: HTMLAudioElement[] = [];
    (window as unknown as { __audio: HTMLAudioElement[] }).__audio = elements;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio { constructor(src?: string) { super(src); elements.push(this); } } as typeof Audio;
  });
  const audio = () => page.evaluate(() => {
    const element = (window as unknown as { __audio: HTMLAudioElement[] }).__audio.find((item) => !!item.src);
    return { time: element?.currentTime ?? 0, paused: element?.paused ?? true };
  });
  const book = await fixture(page, "Lookup narration");
  const saved = await page.request.post("/api/progress", { data: { recordingId: book.book.recordingId, trackId: book.book.tracks[0]!.id, position: 1, duration: book.book.tracks[0]!.duration, updatedAt: Date.now() } });
  expect(saved.ok()).toBe(true);
  await page.goto("/");
  await expect(page.locator(".player-dock .dock-book")).toBeVisible();
  await openRead(page);
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await room.locator(".reader-foot-rest").getByRole("button", { name: "Play narration", exact: true }).click();
  await expect.poll(async () => (await audio()).paused).toBe(false);
  const started = (await audio()).time;
  await expect.poll(async () => (await audio()).time).toBeGreaterThan(started);

  await longPress(page, await wordPoint(room, "Katia", "lowest"));
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  await expectUncovered(room, lookup);
  let before = await audio();
  expect(before.paused).toBe(false);
  await expect.poll(async () => (await audio()).time).toBeGreaterThan(before.time + 0.5);
  const passage = lookup.getByRole("listitem").first().getByRole("button");
  await expect(passage).toBeVisible();
  before = await audio();
  await passage.click();
  const after = await audio();
  expect(after.paused).toBe(false);
  expect(after.time).toBeGreaterThanOrEqual(before.time);
  expect(after.time - before.time, "no seek").toBeLessThan(5);
  await expectUncovered(room, lookup);
  await expect.poll(async () => (await audio()).time).toBeGreaterThan(after.time + 0.5);
  await page.evaluate(() => (window as unknown as { __audio: HTMLAudioElement[] }).__audio.forEach((item) => item.pause()));
});

test("on a desktop the card stands beside the text and narrows a two-page spread to one page", { tag: "@smoke" }, async ({ page }, testInfo) => {
  test.skip(!!testInfo.project.use.isMobile || testInfo.project.name.startsWith("mobile-"), "a desktop window");
  await page.setViewportSize({ width: 1280, height: 800 });
  // The contents beside the text hidden: 1280 leaves room for two pages (reader-two-pages.spec.ts).
  await page.addInitScript(() => { try { localStorage.setItem("sonder-reader-contents", "hidden"); } catch { /* the reader shows the contents */ } });
  const book = await fixture(page, "Lookup desktop");
  await gotoRead(page, book.ebook);
  const room = roomOf(page);
  const host = room.locator(".reader-viewport");
  await expect(host.locator(".prepared-text")).toBeVisible();
  await expect(host).toHaveAttribute("data-spread", "two");
  await settled(room);

  await longPress(page, await wordPoint(room, "Katia"));
  const panel = room.locator("aside.reader-lookup");
  await expect(panel).toHaveAttribute("aria-label", "Look up");
  await expect(panel.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  await expect(host).not.toHaveAttribute("data-spread", /.*/);
  await settled(room);
  const side = await box(panel);
  const text = await box(host);
  expect(intersects(side, text), `the panel ${JSON.stringify(side)} beside the text ${JSON.stringify(text)}`).toBe(false);
  expect(side.x).toBeGreaterThanOrEqual(text.x + text.width - 0.5);
  for (const name of ["Previous page", "Next page"]) expect(intersects(await box(room.getByRole("button", { name, exact: true })), text)).toBe(false);
  await expectTextUncovered(room);
  await expectMarkInBand(room, "Katia");
  // The foot stays on a desktop.
  await expect(room.locator(".reader-player")).toBeVisible();

  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(host).toHaveAttribute("data-spread", "two");
});
