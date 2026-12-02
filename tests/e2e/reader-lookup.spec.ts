// The Lookup card (#936; boards ReaderLookupCard, ReaderLookupExpanded, ReaderLookupCutoff, ReaderLookupFallback,
// ReaderSelectAction, DesktopReaderLookup; ADR 0019 amended 2026-12-01, ADR 0007). A long press on a word opens the
// card docked under the text on a phone (at most 480 high, in the foot's place) with the word marked in a neutral wash
// and kept in view; a phrase dragged over puts Look up in the foot; on a desktop the card is the panel beside the
// text and a two-page spread narrows to one page. In every state nothing is drawn over the text. The narration plays
// on while the card is open, and its passage links move the reader only.
//
// A Guide entry is the server's answer stood in for by a route (preparing a Guide needs a model): its passages name
// real sentences of the fixture. Words the Guide does not hold go to the real server, whose fallback lists the book's
// earlier mentions up to the stored knowledge cutoff.
import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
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

const MILESTONE = "Katia keeps walking from road to road past the quiet fields, the old stone walls and the hills where the wind pulls at her coat.";
/** The Guide's answer for Katia, as the server would give it, at the cutoff the request names. */
function entryAnswer(fixture: Fixture, request: { surface: string; mode?: string; cutoffOrdinal?: number | null }) {
  const one = fixture.sections[0]!;
  const cutoff = request.cutoffOrdinal ?? one.endOrdinal;
  const section = fixture.sections.find((item) => cutoff >= item.startOrdinal && cutoff <= item.endOrdinal) ?? null;
  const passage = (sentence: Sentence) => ({ sentenceId: sentence.id, ordinal: sentence.ordinal, sectionIndex: sentence.section, sectionTitle: fixture.sections.find((item) => item.index === sentence.section)!.title, quote: sentence.text });
  return {
    kind: "entry",
    query: request.surface,
    state: {
      mode: request.mode ?? "spoiler_free", cutoffOrdinal: cutoff, cutoffSentenceId: null, cutoffSectionIndex: section?.index ?? null, cutoffSectionTitle: section?.title ?? null,
      cutoffAtSectionEnd: section?.endOrdinal === cutoff, cutoffPercent: 50, currentOrdinal: one.endOrdinal, currentSectionIndex: one.index, currentSectionTitle: one.title,
      behindReading: cutoff < one.endOrdinal, sections: fixture.sections,
    },
    entry: {
      id: "ge_lookup_spec", canonicalName: "Katia", entryKind: "person",
      coreIdentity: "Katia is a traveller who walks the roads between the towns.",
      recentContext: "She walks past the quiet fields while the wind pulls at her coat.",
      dontConfuseWith: [], aliases: ["Kat"],
      // Both passages are off the first page: following one moves the reader.
      firstIntroduced: passage(find(fixture, "Katia came to the river")),
      mostRecentBeforeHere: passage(find(fixture, "Katia walked along road number 10")),
      milestones: Array.from({ length: 12 }, (_, index) => ({ sectionIndex: one.index, sectionTitle: one.title, endOrdinal: one.endOrdinal - index, endSentenceId: fixture.sentences[one.endOrdinal - index]!.id, coreIdentity: "", recentContext: `${MILESTONE} (${index + 1})` })),
    },
  };
}
/** Katia is answered by the stand-in; every other lookup goes to the server. */
async function routeGuide(page: Page, fixture: Fixture) {
  const asked: { surface: string; cutoffOrdinal?: number | null }[] = [];
  await page.route(`**/api/ebooks/${fixture.ebook}/guide/lookup`, async (route: Route) => {
    const body = route.request().postDataJSON();
    asked.push(body);
    if (!/^katia/i.test(body.surface)) return route.continue();
    await route.fulfill({ json: entryAnswer(fixture, body) });
  });
  return asked;
}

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

test("a long press docks the Lookup card under the text with the word marked and in view, in its entry, milestones and cutoff states", { tag: "@smoke" }, async ({ page }) => {
  const book = await fixture(page, "Lookup phone");
  const asked = await routeGuide(page, book);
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
  await expect(lookup).toContainText("Person");
  await expect(lookup.getByRole("button", { name: /^Knowledge cutoff: Up to .+\. Change it$/ })).toBeVisible();
  await expect(lookup.getByRole("button", { name: /^First introduced, .+: go to the passage$/ })).toBeVisible();
  await expect(lookup.getByRole("button", { name: /^Most recent before here, .+: go to the passage$/ })).toBeVisible();
  expect(asked.at(-1)?.surface).toBe("Katia");
  const docked = (await expectUncovered(room, lookup))!;
  const mark = await expectMarkInBand(room, "Katia");
  expect(mark.y + mark.height, "the word stays above the card").toBeLessThanOrEqual(docked.y + 0.5);

  // Earlier milestones: the card grows to 480 at most and scrolls inside.
  await lookup.getByRole("button", { name: "Earlier milestones · 12", exact: true }).click();
  await expect(lookup.getByRole("list", { name: "Earlier milestones" }).getByRole("listitem")).toHaveCount(12);
  const expanded = (await expectUncovered(room, lookup))!;
  expect(expanded.height).toBeGreaterThan(docked.height);
  expect(await lookup.locator(".reader-lookup-scroll").evaluate((element) => element.scrollHeight > element.clientHeight + 1)).toBe(true);
  await expectMarkInBand(room, "Katia");

  // Mode and the knowledge cutoff, in place, with Done; a step back goes to the server and back.
  await lookup.getByRole("button", { name: /^Knowledge cutoff: / }).click();
  const editor = room.getByRole("region", { name: "Knowledge cutoff", exact: true });
  await expect(editor).toContainText("Katia · knowledge cutoff");
  await expect(editor.getByRole("radiogroup", { name: "Mode" })).toBeVisible();
  await expect(editor.getByRole("button", { name: "One chapter forward", exact: true })).toBeVisible();
  await expectUncovered(room, editor);
  await expectMarkInBand(room, "Katia");
  await editor.getByRole("button", { name: "One chapter back", exact: true }).click();
  await expect(editor.getByRole("button", { name: "One chapter back", exact: true })).toBeDisabled();
  await editor.getByRole("button", { name: "Done", exact: true }).click();
  await expect(card(room).getByRole("heading", { name: "Katia", exact: true })).toBeVisible();

  // Close: the foot is back, the mark gone.
  await card(room).getByRole("button", { name: "Close", exact: true }).click();
  await expect(card(room)).toHaveCount(0);
  await expect(room.locator(".reader-player")).toBeVisible();
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveCount(0);
  await expectUncovered(room);
});

test("a phrase dragged over puts Look up in the foot, and its card lists earlier mentions strictly up to the cutoff", { tag: "@smoke" }, async ({ page }) => {
  const book = await fixture(page, "Lookup phrase");
  // The reader has reached the fourth paragraph; the cutoff stays back after the first, so only the first old lantern
  // lies at or before it and the second and later mentions stay hidden.
  const cutoff = find(book, "The old lantern swung");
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
  expect((await page.request.put(`/api/ebooks/${book.ebook}/guide/state`, { data: { cutoffOrdinal: cutoff.ordinal } })).ok()).toBe(true);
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
  await expect(lookup).toContainText("Not in the guide");
  await expect(lookup.getByRole("heading", { name: "Earlier mentions in this book", exact: true })).toBeVisible();
  await expect(bar).toHaveCount(0);
  expect(await page.evaluate(() => document.getSelection()?.toString() ?? "")).toBe("");
  const mentions = lookup.getByRole("list", { name: "Earlier mentions in this book" }).getByRole("listitem");
  await expect(mentions).toHaveCount(1);
  await expect(mentions.nth(0)).toContainText("The old lantern swung from the hook above the door.");
  for (const later of ["She lit the old lantern", "went out in the rain", "ferry"]) await expect(lookup).not.toContainText(later);
  await expect(lookup).not.toContainText(/last seen/i);
  await expectUncovered(room, lookup);
  await expectMarkInBand(room, "old lantern");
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
  await routeGuide(page, book);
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

  await longPress(page, await wordPoint(room, "Katia"));
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  const pill = lookup.getByRole("button", { name: /^Knowledge cutoff: / });
  const frozen = await pill.getAttribute("aria-label");
  await expectUncovered(room, lookup);
  // Open: the narration plays on, and the card's cutoff does not follow it.
  let before = await audio();
  expect(before.paused).toBe(false);
  await expect.poll(async () => (await audio()).time).toBeGreaterThan(before.time + 0.5);
  await expect(pill).toHaveAttribute("aria-label", frozen!);

  // First introduced: the reader shows that sentence (another chapter); the narration neither jumps nor stops.
  const shownIn = (text: string) => room.locator(".reader-viewport").evaluate((host, text) => {
    const band = host.getBoundingClientRect();
    const element = [...host.querySelectorAll("[data-s]")].find((item) => item.textContent?.startsWith(text));
    const rect = element ? [...element.getClientRects()].find((value) => value.width > 0) : null;
    return !!rect && rect.left >= band.left - 0.5 && rect.right <= band.right + 0.5 && rect.top >= band.top - 0.5 && rect.bottom <= band.bottom + 0.5;
  }, text);
  expect(await shownIn("Katia came to the river")).toBe(false);
  before = await audio();
  await lookup.getByRole("button", { name: /^First introduced, / }).click();
  await expect.poll(() => shownIn("Katia came to the river")).toBe(true);
  let after = await audio();
  expect(after.paused).toBe(false);
  expect(after.time).toBeGreaterThanOrEqual(before.time);
  expect(after.time - before.time, "no seek").toBeLessThan(5);

  // Most recent before here: the same.
  before = await audio();
  await lookup.getByRole("button", { name: /^Most recent before here, / }).click();
  await expect.poll(() => shownIn("Katia walked along road number 10")).toBe(true);
  after = await audio();
  expect(after.paused).toBe(false);
  expect(after.time).toBeGreaterThanOrEqual(before.time);
  expect(after.time - before.time, "no seek").toBeLessThan(5);
  await expect(lookup).toBeVisible();
  await expect(pill).toHaveAttribute("aria-label", frozen!);
  await expectUncovered(room, lookup);
  await expect.poll(async () => (await audio()).time).toBeGreaterThan(after.time + 0.5);
  await page.evaluate(() => (window as unknown as { __audio: HTMLAudioElement[] }).__audio.forEach((item) => item.pause()));
});

test("on a desktop the card and the Guide share the side slot beside the text, and either narrows a two-page spread to one page", { tag: "@smoke" }, async ({ page }, testInfo) => {
  test.skip(!!testInfo.project.use.isMobile || testInfo.project.name.startsWith("mobile-"), "a desktop window");
  await page.setViewportSize({ width: 1280, height: 800 });
  // The contents beside the text hidden: 1280 leaves room for two pages (reader-two-pages.spec.ts).
  await page.addInitScript(() => { try { localStorage.setItem("sonder-reader-contents", "hidden"); } catch { /* the reader shows the contents */ } });
  const book = await fixture(page, "Lookup desktop");
  await routeGuide(page, book);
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

  // All entries: the Guide's browser takes the same slot; the spread stays one page.
  await panel.getByRole("button", { name: "All entries", exact: true }).click();
  const guide = room.locator("aside[aria-label='Guide']");
  await expect(guide).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(room.locator(".reader-viewport .sonder-lookup")).toHaveCount(0);
  await expect(host).not.toHaveAttribute("data-spread", /.*/);
  await settled(room);
  expect(intersects(await box(guide), await box(host))).toBe(false);
  await expectTextUncovered(room);
  // A long press replaces the Guide's browser with the card.
  await longPress(page, await wordPoint(room, "Katia"));
  await expect(panel.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  await expect(guide).toHaveCount(0);

  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(host).toHaveAttribute("data-spread", "two");
});

test("linked entities inside a Lookup card navigate in-place at the same cutoff with Back (#955)", async ({ page }) => {
  const book = await fixture(page, "Lookup linked entities");
  const one = book.sections[0]!;
  const asked: { surface: string; entryId?: string | null; cutoffOrdinal?: number | null }[] = [];
  await page.route(`**/api/ebooks/${book.ebook}/guide/lookup`, async (route: Route) => {
    const body = route.request().postDataJSON();
    asked.push(body);
    const base = entryAnswer(book, body);
    if (body.entryId === "ge_future_hunter" || /^future hunter$/i.test(body.surface)) {
      return route.fulfill({
        json: {
          ...base,
          entry: {
            ...base.entry,
            id: "ge_future_hunter",
            canonicalName: "Future Hunter",
            coreIdentity: "Future Hunter is a rival tracker watching Katia from the ridge.",
            recentContext: "He waits near the bridge.",
            aliases: [],
            linkedEntities: [{ id: "ge_lookup_spec", canonicalName: "Katia", surfaces: ["Katia"] }],
          },
        },
      });
    }
    if (/^katia/i.test(body.surface)) {
      return route.fulfill({
        json: {
          ...base,
          entry: {
            ...base.entry,
            recentContext: "Future Hunter claims Katia cannot cross the bridge unless Future Hunter's group fails.",
            linkedEntities: [{ id: "ge_future_hunter", canonicalName: "Future Hunter", surfaces: ["Future Hunter"] }],
          },
          // The AI answer carries the entries its own words name.
          cachedAi: {
            cached: true, answer: "Mordecai trusts Katia.", modelId: "test-model", cutoffOrdinal: one.endOrdinal, cutoffSectionTitle: one.title,
            mode: "spoiler_free", stale: false, newerMentions: 0, createdAt: 1,
            linkedEntities: [{ id: "ge_mordecai", canonicalName: "Mordecai", surfaces: ["Mordecai"] }],
          },
        },
      });
    }
    return route.continue();
  });

  await gotoRead(page, book.ebook);
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await settled(room);

  await longPress(page, await wordPoint(room, "Katia"));
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  // Mentioned entity is linked as a button; Katia itself is never self-linked.
  const futureLinks = lookup.locator("button.guide-entity-link", { hasText: "Future Hunter" });
  await expect(futureLinks).toHaveCount(2);
  await expect(lookup.locator("button.guide-entity-link", { hasText: "Katia" })).toHaveCount(0);
  await expect(lookup.locator(".reader-lookup-ai button.guide-entity-link")).toHaveText(["Mordecai"]);

  // Clicking the linked entity opens it in-place at the same cutoff and shows Back to Katia.
  await futureLinks.first().click();
  await expect(lookup.getByRole("heading", { name: "Future Hunter", exact: true })).toBeVisible();
  expect(asked.at(-1)?.entryId).toBe("ge_future_hunter");
  expect(asked.at(-1)?.cutoffOrdinal).toBe(one.endOrdinal);
  // The link that was pressed is gone with Katia's entry: the card holds the focus.
  await expect(lookup).toBeFocused();

  const back = lookup.getByRole("button", { name: "Back to Katia", exact: true });
  await expect(back).toBeVisible();
  await back.click();
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  await expect(lookup.getByRole("button", { name: /^Back to / })).toHaveCount(0);

  // After a link is followed, Escape still closes the card.
  await futureLinks.first().click();
  await expect(lookup.getByRole("heading", { name: "Future Hunter", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(lookup).toHaveCount(0);
});
