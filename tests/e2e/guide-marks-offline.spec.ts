// Term highlights and the Guide kept on this device (#937; boards ReaderMarks, ReaderMarksAppearance; ADR 0019 amended
// 2026-12-01, ADR 0007). Appearance's Term highlights (Off, Smart, All) is saved and comes back after a reload; a tap
// on a highlight opens its Lookup card at once, also in the outer 15% of a page in Pages mode, where a tap otherwise
// turns the page; a highlight stays drawn in the narrated sentence's accent. Keep on this device keeps the Guide with
// the book's text, and without a connection the highlights, the Lookup card (an entry, and a word's earlier mentions)
// and the Guide page answer from this device.
//
// A Guide is prepared by a model, so its bundle is a stand-in route here, built from the fixture's real sentences; the
// reader's Guide state is stood in for likewise (a cutoff at the end of chapter one). Everything else is the real app.
import { test, expect, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { gotoRead } from "./read-face";
import { closeAppearance, openAppearance } from "./reader-appearance";
import { revealControls } from "./reader-controls";

// Without a service worker the app's own code answers from this device (Keep's text and Guide are its own stores).
test.use({ serviceWorkers: "block" });
const made: string[] = [];
let appearance: unknown = null;
test.afterEach(async ({ page, context }) => {
  await context.setOffline(false);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  // The user's appearance as it was before the test (one user for the whole suite).
  if (appearance) await page.request.put("/api/appearance", { data: appearance });
  appearance = null;
  for (const workId of made.splice(0)) await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`);
});

// Chapter one: ten paragraphs that each begin with Katia; the old lantern in the first, second and fourth.
const paragraph = (index: number) =>
  `<p>Katia walked along road number ${index + 1} past the quiet fields and the old stone walls. The wind came over the hills and pulled at her coat as she went on.${
    index === 0 ? " The old lantern swung from the hook above the door." : index === 1 ? " She lit the old lantern by the well." : index === 3 ? " The old lantern went out in the rain." : ""
  }</p>`;
const CHAPTER_ONE = Array.from({ length: 10 }, (_, index) => paragraph(index)).join("");
const CHAPTER_TWO = "<p>Katia came to the river at last. The old lantern hung from the ferry's post.</p>";
const IDENTITY = "Katia is a traveller who walks the roads between the towns.";

type Sentence = { id: string; text: string; ordinal: number; section: number; title: string };

/** An ebook-only book of the fixture, its sentences in the Guide's order, and its chapters. */
async function fixture(page: Page) {
  const title = `Marks ${randomUUID().slice(0, 8)}`;
  const imported = await page.request.post("/api/ebooks/import", { multipart: { file: { name: `${title}.epub`, mimeType: "application/epub+zip", buffer: await readerFixture({ title, bodies: [CHAPTER_ONE, CHAPTER_TWO] }) } } });
  expect(imported.ok()).toBe(true);
  const ebook = (await imported.json()).id as string;
  const reader = await (await page.request.get(`/api/reader/${encodeURIComponent(ebook)}`)).json();
  made.push(reader.workId);
  const sentences: Sentence[] = [];
  const sections: { index: number; title: string; startOrdinal: number; endOrdinal: number; body: boolean }[] = [];
  for (const section of reader.sections as { index: number; title: string; paragraphs: { id: string; text: string }[] }[]) {
    const start = sentences.length;
    for (const sentence of section.paragraphs) sentences.push({ id: sentence.id, text: sentence.text, ordinal: sentences.length, section: section.index, title: section.title });
    if (sentences.length > start) sections.push({ index: section.index, title: section.title, startOrdinal: start, endOrdinal: sentences.length - 1, body: true });
  }
  const one = sections.find((section) => sentences.slice(section.startOrdinal, section.endOrdinal + 1).some((sentence) => sentence.text.includes("road number 1 ")))!;
  expect(one, "chapter one").toBeTruthy();
  return { ebook, workId: reader.workId as string, sentences, sections, one };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * The Guide as the server would keep it: Katia, introduced in the first paragraph, with every paragraph's first Katia
 * a first mention in its section; Smart marks only the first (new), All every one.
 */
function bundleOf(book: Fixture) {
  const katias = book.sentences.filter((sentence) => sentence.text.startsWith("Katia walked"));
  const first = katias[0]!;
  return {
    editionId: book.ebook, buildId: "gb_marks_spec", status: "ready", completedEndOrdinal: book.sentences.length - 1, completedChunks: 2, totalChunks: 2,
    modelId: null, updatedAt: 1, sentenceCount: book.sentences.length, sections: book.sections,
    entries: [{ id: "ge_katia", canonicalName: "Katia", kind: "person", firstOrdinal: first.ordinal, firstSentenceId: first.id, firstSection: first.section }],
    aliases: [],
    snapshots: [{ entryId: "ge_katia", chunkIndex: 0, startOrdinal: book.one.startOrdinal, endOrdinal: book.one.endOrdinal, endSentenceId: book.sentences[book.one.endOrdinal]!.id, sectionIndex: book.one.index, coreIdentity: IDENTITY, recentContext: "She walks past the quiet fields.", dontConfuseWith: [], salienceScore: 1 }],
    mentions: katias.map((sentence, index) => ({
      entryId: "ge_katia", sentenceId: sentence.id, ordinal: sentence.ordinal, sectionIndex: sentence.section, charStart: 0, charEnd: 5, surface: "Katia",
      isFirstInSection: true, sectionsSincePrior: index ? 1 : null, salienceScore: index ? 1 : 2,
    })),
  };
}
/** The bundle, and the reader's state with the cutoff at the end of chapter one (where the reader stands). */
async function routeGuide(page: Page, book: Fixture) {
  const bundle = bundleOf(book);
  const end = book.one.endOrdinal;
  const state = {
    mode: "spoiler_free", cutoffOrdinal: end, cutoffSentenceId: book.sentences[end]!.id, cutoffSectionIndex: book.one.index, cutoffSectionTitle: book.one.title,
    cutoffAtSectionEnd: true, cutoffPercent: 50, currentOrdinal: end, currentSectionIndex: book.one.index, currentSectionTitle: book.one.title, behindReading: false,
    sections: book.sections.filter((section) => section.startOrdinal <= end).map(({ body: _, ...section }) => section),
  };
  await page.route(`**/api/ebooks/${book.ebook}/guide/bundle`, (route) => route.fulfill({ json: bundle, headers: { ETag: `"${bundle.buildId}:${bundle.completedEndOrdinal}:1"` } }));
  await page.route(`**/api/ebooks/${book.ebook}/guide/state**`, (route) => route.fulfill({ json: state }));
}

const roomOf = (page: Page) => page.locator(".reader-room.inline-reader");
const marks = (room: Locator) => room.locator(".reader-viewport .sonder-term-mark");
const card = (room: Locator) => room.getByRole("region", { name: "Look up", exact: true });
const termChoice = (panel: Locator, name: "Off" | "Smart" | "All") => panel.getByRole("radiogroup", { name: "Term highlights", exact: true }).getByRole("radio", { name, exact: true });
/** The marks drawn inside the text band now. */
const drawnMarks = (room: Locator) =>
  room.locator(".reader-viewport").evaluate((host) => {
    const band = host.getBoundingClientRect();
    return [...host.querySelectorAll(".sonder-term-mark")].filter((mark) => {
      const rect = mark.getBoundingClientRect();
      return rect.width > 0 && rect.left >= band.left && rect.right <= band.right && rect.top >= band.top && rect.bottom <= band.bottom;
    }).length;
  });
/** A word drawn in the band, in a sentence holding `inside`: its centre. */
async function wordPoint(room: Locator, word: string, inside: string) {
  const point = await room.locator(".reader-viewport").evaluate((host, { word, inside }) => {
    const band = host.getBoundingClientRect();
    const walker = document.createTreeWalker(host.querySelector(".prepared-text")!, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement?.closest("[data-s]")?.textContent?.includes(inside)) continue;
      const at = node.textContent!.indexOf(word);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + word.length);
      const rect = [...range.getClientRects()].find((value) => value.width > 0);
      if (rect && rect.left >= band.left && rect.right <= band.right - 32 && rect.top >= band.top && rect.bottom <= band.bottom) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  }, { word, inside });
  expect(point, `"${word}" is drawn in the band`).not.toBeNull();
  return point!;
}

test("Term highlights: Off, Smart and All are saved; a tap on one in a page's outer 15% opens its card instead of a page turn; it stays drawn in the narrated sentence", { tag: "@smoke" }, async ({ page }) => {
  appearance = await (await page.request.get("/api/appearance")).json();
  // Start with the same reader settings regardless of what an earlier spec saved.
  const reader = (appearance as { reader: Record<string, unknown> }).reader;
  expect((await page.request.put("/api/appearance", { data: { ...(appearance as object), reader: { ...reader, mode: "paginated", font: "serif", size: 19, lineHeight: 1.7, margin: 20, width: 720, termHighlights: "smart" } } })).ok()).toBe(true);
  const book = await fixture(page);
  await routeGuide(page, book);
  await gotoRead(page, book.ebook);
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  // Smart, the default: only Katia's first, new mention is marked; it is a dotted line in the text's own colour.
  await expect(marks(room)).toHaveCount(1);
  const look = await marks(room).first().evaluate((mark) => ({ ...(({ textDecorationLine, textDecorationStyle }) => ({ textDecorationLine, textDecorationStyle }))(getComputedStyle(mark)), text: mark.textContent }));
  expect(look).toEqual({ textDecorationLine: "underline", textDecorationStyle: "dotted", text: "Katia" });

  // All, then Off, from Appearance; Off survives a reload.
  let panel = await openAppearance(page, room);
  await expect(termChoice(panel, "Smart")).toHaveAttribute("aria-checked", "true");
  await termChoice(panel, "All").click();
  await expect.poll(() => drawnMarks(room)).toBeGreaterThan(1);
  await termChoice(panel, "Off").click();
  await expect(marks(room)).toHaveCount(0);
  await page.reload();
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  panel = await openAppearance(page, room);
  await expect(termChoice(panel, "Off")).toHaveAttribute("aria-checked", "true");
  await expect(marks(room)).toHaveCount(0);
  await termChoice(panel, "All").click();
  await expect.poll(() => drawnMarks(room)).toBeGreaterThan(1);
  await closeAppearance(room);

  // Put a visible, real Term mark in the right edge's 15%. Its original position depends on font metrics and column
  // wrapping; relative positioning preserves its sentence and hit testing without relying on those coincidences.
  const viewport = room.locator(".reader-viewport");
  await expect(viewport).toHaveAttribute("data-mode", "pages");
  const target = await viewport.evaluate((host) => {
    const band = host.getBoundingClientRect();
    const mark = [...host.querySelectorAll<HTMLElement>(".sonder-term-mark")].find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.width > 0 && rect.left >= band.left && rect.right <= band.right && rect.top >= band.top && rect.bottom <= band.bottom;
    });
    if (!mark) return null;
    const rect = mark.getBoundingClientRect();
    mark.style.position = "relative";
    mark.style.left = `${band.left + band.width * 0.875 - (rect.left + rect.width / 2)}px`;
    mark.style.zIndex = "1";
    const moved = mark.getBoundingClientRect();
    const x = moved.left + moved.width / 2, y = moved.top + moved.height / 2;
    return {
      x, y, fraction: (x - band.left) / band.width, text: mark.textContent,
      hit: host.ownerDocument.elementFromPoint(x, y)?.closest(".sonder-term-mark") === mark,
      sentence: mark.closest("[data-s]")!.getAttribute("data-s"),
    };
  });
  expect(target, "a visible Term mark").not.toBeNull();
  expect(target!.text).toBe("Katia");
  expect(target!.hit, "the point hits the Term mark").toBe(true);
  expect(target!.fraction, "the tap lies in the right edge's 15%").toBeGreaterThan(0.85);
  expect(target!.fraction).toBeLessThan(1);
  const before = await viewport.locator(".prepared-scroll").evaluate((element) => element.scrollLeft);
  await page.mouse.click(target!.x, target!.y);
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  // The card's word is the tapped one, still in the band: the tap turned no page.
  const looked = room.locator(".reader-viewport .sonder-lookup");
  await expect(looked.first()).toBeVisible();
  expect(await looked.first().evaluate((mark) => mark.closest("[data-s]")!.getAttribute("data-s"))).toBe(target!.sentence);
  await lookup.getByRole("button", { name: "Close", exact: true }).click();
  await expect(lookup).toHaveCount(0);
  // The right-edge tap opened the card without advancing the page.
  await expect.poll(() => viewport.locator(".prepared-scroll").evaluate((element) => element.scrollLeft)).toBe(before);

  // In the narrated sentence (its accent background) the highlight is still the dotted line, in the text's colour.
  const narrated = await marks(room).first().evaluate((mark) => {
    const sentence = mark.closest("[data-s]") as HTMLElement;
    sentence.classList.add("sonder-follow");
    const style = getComputedStyle(mark);
    const result = { line: style.textDecorationLine, style: style.textDecorationStyle, color: style.textDecorationColor, background: getComputedStyle(sentence).backgroundColor };
    sentence.classList.remove("sonder-follow");
    return result;
  });
  expect(narrated.line).toBe("underline");
  expect(narrated.style).toBe("dotted");
  expect(narrated.background).not.toBe("rgba(0, 0, 0, 0)");
  expect(narrated.color).not.toMatch(/rgba\(\d+, \d+, \d+, 0\)|transparent/);
});

/** A preference of the shared device database (`sonder`), or undefined. */
const stored = (page: Page, key: string) =>
  page.evaluate(
    (key) =>
      new Promise<any>((resolve) => {
        const open = indexedDB.open("sonder");
        open.onerror = () => resolve(undefined);
        open.onsuccess = () => {
          const db = open.result;
          const get = db.transaction("preferences").objectStore("preferences").get(key);
          get.onsuccess = () => (resolve(get.result?.value), db.close());
          get.onerror = () => (resolve(undefined), db.close());
        };
      }),
    key,
  );
/** A press held on a point, past the reader's 550 ms, without moving. */
async function longPress(page: Page, point: { x: number; y: number }) {
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.waitForTimeout(800);
  await page.mouse.up();
}

test("Keep on this device keeps the Guide: without a connection the highlights, the Lookup card, earlier mentions and the Guide page answer from this device", async ({ page, context }) => {
  const book = await fixture(page);
  await routeGuide(page, book);
  const region = page.getByRole("region", { name: "Book", exact: true });
  await page.goto(`/#book/${encodeURIComponent(book.workId)}`);
  await region.getByRole("switch", { name: "Keep on this device", exact: true }).click();
  await expect(region.locator("#book-keep-line")).toHaveText(/^Ebook · \d+ KB$/, { timeout: 20_000 });
  // The Guide is kept with the text.
  await expect.poll(async () => (await stored(page, `guide-bundle:${book.ebook}`))?.bundle?.buildId, { timeout: 10_000 }).toBe("gb_marks_spec");

  await gotoRead(page, book.ebook, "hash");
  const room = roomOf(page);
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await expect(marks(room)).toHaveCount(1);

  // No connection from here; the stand-ins are gone too.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await context.setOffline(true);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // A tap on the highlight: Katia's entry from the kept Guide.
  await marks(room).first().click();
  const lookup = card(room);
  await expect(lookup.getByRole("heading", { name: "Katia", exact: true })).toBeVisible();
  await expect(lookup).toContainText(IDENTITY);
  await lookup.getByRole("button", { name: "Close", exact: true }).click();
  await expect(lookup).toHaveCount(0);

  // A word the Guide does not hold: its earlier mentions, from the kept sentences, before the place.
  await longPress(page, await wordPoint(room, "lantern", "She lit the old lantern"));
  await expect(lookup.getByRole("heading", { name: "lantern", exact: true })).toBeVisible();
  await expect(lookup).toContainText("Not in the guide");
  const mentions = lookup.getByRole("list", { name: "Earlier mentions in this book" }).getByRole("listitem");
  await expect(mentions).toHaveCount(1);
  await expect(mentions.first()).toContainText("The old lantern swung from the hook above the door.");
  for (const later of ["went out in the rain", "ferry"]) await expect(lookup).not.toContainText(later);
  await lookup.getByRole("button", { name: "Close", exact: true }).click();

  // The Guide page (`#book/<workId>/guide`), opened from the reader as Chapters' neighbour: from this device, Katia
  // listed and opened.
  await revealControls(page, room);
  await room.locator(".reader-player").getByRole("button", { name: "Chapters", exact: true }).click();
  await page.getByRole("radio", { name: "Guide" }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}/guide$`));
  await expect(page.getByRole("heading", { name: "Guide", exact: true })).toBeVisible();
  const entry = page.getByRole("button", { name: /Katia/ });
  await expect(entry).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("alert")).toHaveCount(0);
  await entry.click();
  await expect(page.getByText(IDENTITY).first()).toBeVisible();
  await expect(page.getByText("First introduced")).toBeVisible();

  // Back in the reader, still offline: the highlight is drawn again from the kept Guide.
  await gotoRead(page, book.ebook, "hash");
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  await expect(marks(room)).toHaveCount(1);
  expect(errors).toEqual([]);
});
