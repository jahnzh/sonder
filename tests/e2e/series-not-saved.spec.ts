// @projects firefox, mobile-iphone-series
// A series that is not saved (#564, spec #560 "The Series page" and "The Add sheet"; boards SeriesNotSaved.dc.html,
// SeriesSave.dc.html): `#series/<id>` opens the same page with Save series as its one main action, from a book's
// series line too, and Back returns to the book. Save series opens the sheet captioned Save series; saving shows the
// saved series. The sheet's address on a reload; without a connection the address shows the Library. The measures
// at phone size and on a desktop. Discover's series row and the changed choice are in series-discovery.spec.ts.
//
// Each test runs its own server on a throwaway database (as series-new.spec.ts does): the specs before this one on the
// suite's server save The Crossing (#701, #702), add Crossing Two and read AudiobookDB's series, and this
// spec reads a series that is not saved with only Alice in the library. On the suite's server it saw that state: the
// sheet offered two books, not three, and Crossing Two was not on offer (#564's fix round).
import { mkdirSync } from "node:fs";
import { type Page } from "@playwright/test";
import { test, expect } from "./own-server";
import { noOverflow } from "./overflow";
import { connectAudiobookDb, listCrossingThree, saveSheet } from "./series-save";

test.use({ serviceWorkers: "block" });

const OUT = "OUT";
mkdirSync(OUT, { recursive: true });
const ALICE = "Alice’s Adventures in Wonderland";

const savedIds = async (page: Page) => ((await (await page.request.get("/api/series")).json()) as { id: string }[]).map((series) => series.id);
const libraryBooks = async (page: Page) =>
  ((await (await page.request.get("/api/books")).json()) as { title: string; inLibrary: boolean; workId: string }[]).filter((book) => book.inLibrary);

/**
 * Series `id` is not saved on the test's fresh server; AudiobookDB is connected and Alice (added by
 * the fixture route; AudiobookDB book 501) is the only book of The Crossing in the library, so the sheet offers every
 * other one.
 */
async function notSaved(page: Page, id: string) {
  await connectAudiobookDb(page);
  if (!(await libraryBooks(page)).some((book) => book.title === ALICE))
    expect((await page.request.post("/api/__fixture/library-book", { data: { title: "Alice’s Adventures in Wonderland", author: "Lewis Carroll" } })).ok()).toBe(true);
  const titles = (await libraryBooks(page)).map((book) => book.title);
  expect(titles).toContain(ALICE);
  expect(titles.filter((title) => /Crossing/.test(title))).toEqual([]);
  expect(await savedIds(page)).not.toContain(id);
}

test.afterEach(async ({ page }) => {
  await page.context().setOffline(false);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const region = (page: Page) => page.getByRole("region", { name: "Series", exact: true });
const books = (page: Page) => region(page).getByRole("list", { name: /^Books · \d+$/ });
const related = (page: Page) => region(page).getByRole("list", { name: /^Related works · \d+$/ });
const row = (page: Page, title: string) => region(page).getByRole("listitem").filter({ hasText: title });
const saveButton = (page: Page) => region(page).getByRole("button", { name: "Save series", exact: true });
const box = async (locator: ReturnType<Page["locator"]>) => (await locator.boundingBox())!;
const settled = (page: Page) => page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));

/** Alice's work in the library says it is book 1 of `series` (her work is linked to no AudiobookDB book). */
async function aliceInSeries(page: Page, series: { id: string; name: string; position: number; saved: boolean }) {
  const alice = (await libraryBooks(page)).find((book) => book.title === ALICE)!;
  await page.route("**/api/library", async (route) => {
    const headers = { ...route.request().headers() };
    delete headers["if-none-match"];
    const works = await (await route.fetch({ headers })).json();
    const next = works.map((work: any) => (work.workId === alice.workId ? { ...work, series: [series] } : work));
    await route.fulfill({ status: 200, contentType: "application/json", json: next }).catch(() => {});
  });
  return alice.workId;
}

test("a book's series line opens a series that is not saved; Back to the book; Save series from there shows the saved series", async ({ page }) => {
  await notSaved(page, "702");
  const workId = await aliceInSeries(page, { id: "702", name: "The Crossing", position: 1, saved: false });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`/#book/${encodeURIComponent(workId)}`);
  await page.getByRole("button", { name: "The Crossing · Book 1", exact: true }).click();
  await expect(page).toHaveURL(/#series\/702$/);
  // The page, not the dialog: one Title, the back button to the book, the intro counting its books, Save series.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(["The Crossing"]);
  await expect(region(page).getByText("Bea South · 1 book", { exact: true })).toBeVisible();
  await expect(saveButton(page)).toBeVisible();
  await expect(row(page, ALICE).getByRole("button", { name: new RegExp(`^1 ${ALICE} `) })).toBeVisible();
  await expect(region(page).getByRole("button", { name: "Remove series", exact: true })).toHaveCount(0);

  // Back from the page to the book.
  await region(page).getByRole("button", { name: "Back to the book", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(workId)}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText([ALICE]);

  // Again, and Save series: the only book is in the library, so nothing is offered and the button saves the series
  // alone, linking the book.
  await page.getByRole("button", { name: "The Crossing · Book 1", exact: true }).click();
  await expect(page).toHaveURL(/#series\/702$/);
  await saveButton(page).click();
  const sheet = saveSheet(page);
  await expect(sheet.getByRole("heading", { name: /^Not in your library · 0$/ })).toBeVisible();
  await expect(sheet.getByText("There are no missing books available to add.")).toBeVisible();
  const posted = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/series");
  await sheet.getByRole("button", { name: "Save series", exact: true }).click();
  const body = (await posted).postDataJSON();
  expect(body).toEqual({ id: "702", bookIds: ["501"], searchAudio: false, searchEbooks: false, language: "en" });
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/#series\/702$/);
  await expect(region(page).getByText(/^Bea South · \d+ of 1 finished$/)).toBeVisible();
  await expect(saveButton(page)).toHaveCount(0);
  expect(await savedIds(page)).toContain("702");
  // The book is linked, not added again.
  expect((await libraryBooks(page)).filter((book) => book.title === ALICE)).toHaveLength(1);
  // Back from the saved series to the book.
  await region(page).getByRole("button", { name: "Back to the book", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(workId)}$`));
  expect(errors).toEqual([]);
});

test("the Save series sheet's address on a reload opens with the defaults; without a connection the address shows the Library", async ({ page }) => {
  await notSaved(page, "701");
  await page.goto("/#series/701/add");
  const sheet = saveSheet(page);
  await expect(sheet.getByRole("checkbox", { name: "Crossing Two Book 2", exact: true })).toBeChecked();
  await expect(sheet.getByRole("checkbox", { name: "Future Crossing Book 3", exact: true })).not.toBeChecked();
  await expect(sheet.getByRole("button", { name: "Save series and add 1 book", exact: true })).toBeVisible();
  // Close goes to the page under it; nothing is saved.
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(/#series\/701$/);
  await expect(saveButton(page)).toBeVisible();
  expect(await savedIds(page)).not.toContain("701");

  // Without a connection a series that is not saved cannot be read: its address shows the Library.
  await page.goto("/#library");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.context().setOffline(true);
  await page.evaluate(() => (location.hash = "#series/701"));
  await expect(page).toHaveURL(/#library$/);
  await expect(region(page)).toHaveCount(0);
});

test("with the other The Crossing saved and Crossing Two already in the library, #series/701 shows its own books and offers only the rest", async ({ page }) => {
  // The state the suite's server left this spec in: Crossing Two added (saved with The Crossing, which was removed
  // with its books kept), and the other series of the same name, Bea South's #702, saved with Alice.
  await notSaved(page, "701");
  expect((await page.request.post("/api/series", { data: { id: "701", bookIds: ["503"] } })).ok()).toBe(true);
  expect((await page.request.delete("/api/series/701", { data: {} })).ok()).toBe(true);
  expect((await page.request.post("/api/series", { data: { id: "702", bookIds: ["501"] } })).ok()).toBe(true);
  expect(await savedIds(page)).toEqual(["702"]);
  // AudiobookDB lists The Crossing's four first works (Crossing Three only once a spec asks for it).
  await listCrossingThree(page, false);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/#series/701");
  // Ada North's series, not the saved one of the same name; not saved, so Save series and no Remove series.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(["The Crossing"]);
  await expect(region(page).getByText("Ada North · 3 books", { exact: true })).toBeVisible();
  await expect(saveButton(page)).toBeVisible();
  await expect(region(page).getByRole("button", { name: "Remove series", exact: true })).toHaveCount(0);
  // Crossing Two is a book in the library: its line, and it opens.
  await expect(row(page, "Crossing Two").getByRole("button", { name: /^2 Crossing Two / })).toBeVisible();
  await expect(row(page, "Future Crossing")).toHaveAccessibleName(/Not released yet$/);

  // The sheet offers the two books not in the library, neither chosen by default; saving sends both books in it.
  await saveButton(page).click();
  const sheet = saveSheet(page);
  await expect(sheet.getByRole("heading", { level: 1 })).toHaveText("The Crossing");
  await expect(sheet.getByText("Ada North", { exact: true })).toBeVisible();
  await expect(sheet.getByRole("group", { name: "Not in your library · 2", exact: true })).toBeVisible();
  await expect(sheet.getByRole("checkbox")).toHaveCount(2);
  await expect(sheet.getByRole("checkbox", { name: "Crossing Two Book 2", exact: true })).toHaveCount(0);
  await expect(sheet.getByRole("checkbox", { name: "Future Crossing Book 3", exact: true })).not.toBeChecked();
  await expect(sheet.getByRole("checkbox", { name: "Crossing Companion Related work", exact: true })).not.toBeChecked();
  const posted = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/series");
  await sheet.getByRole("button", { name: "Save series", exact: true }).click();
  const body = (await posted).postDataJSON();
  expect(body.id).toBe("701");
  expect([...body.bookIds].sort()).toEqual(["501", "503"]);
  await expect(sheet).toHaveCount(0);
  await expect(page).toHaveURL(/#series\/701$/);
  // The saved form.
  await expect(region(page).getByText(/^Ada North · \d+ of \d+ finished$/)).toBeVisible();
  await expect(region(page).getByRole("button", { name: "Remove series", exact: true })).toBeVisible();
  expect((await savedIds(page)).sort()).toEqual(["701", "702"]);
  // Each book once.
  const titles = (await libraryBooks(page)).map((book) => book.title);
  expect(titles.filter((title) => title === "Crossing Two")).toHaveLength(1);
  expect(titles.filter((title) => title === ALICE)).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("measured against SeriesNotSaved and SeriesSave at phone size and on a desktop", async ({ page }) => {
  await notSaved(page, "701");
  const page_ = async (desktop: boolean) => {
    await expect(books(page)).toBeVisible();
    // One Title, the series' name, also on a desktop: a series that is not saved is one column, not beside the list.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(["The Crossing"]);
    await expect(page.getByRole("region", { name: "Saved series", exact: true })).toHaveCount(0);
    await expect(region(page).getByRole("heading", { level: 2 })).toHaveText([/^Books · 3$/, "Related works · 1"]);
    const heights = (list: ReturnType<typeof books>) =>
      list.evaluate((element) => [...element.querySelectorAll(".part-book-row")].map((shown) => (shown as HTMLElement).getBoundingClientRect().height));
    expect(new Set(await heights(books(page)))).toEqual(new Set([56]));
    expect(new Set(await heights(related(page)))).toEqual(new Set([64]));
    // The intro, Save series under it (44 high, the column's width), then Books, then Related works; no Remove series.
    const intro = await box(region(page).getByText("Ada North · 3 books", { exact: true }));
    const save = await box(saveButton(page));
    const list = await box(books(page));
    const column = await box(region(page));
    expect(save.height).toBe(44);
    expect(Math.abs(save.width - column.width)).toBeLessThanOrEqual(1);
    expect(save.y).toBeGreaterThan(intro.y + intro.height - 1);
    expect(save.y - (intro.y + intro.height)).toBeLessThanOrEqual(17);
    expect(list.y).toBeGreaterThan(save.y + save.height);
    expect((await box(related(page))).y).toBeGreaterThan(list.y);
    await expect(region(page).getByRole("button", { name: "Remove series", exact: true })).toHaveCount(0);
    await expect(region(page).getByRole("button", { name: /^Add / })).toHaveCount(0);
    if (desktop) expect(column.width).toBeLessThanOrEqual(560);
    await noOverflow(page);
  };
  const sheet = saveSheet(page);
  const sheetMeasure = async () => {
    await expect(sheet.getByRole("group", { name: /^Not in your library · \d+$/ })).toBeVisible();
    const heights = (selector: string) =>
      sheet.evaluate((element, s) => [...element.querySelectorAll(s)].map((shown) => (shown as HTMLElement).clientHeight), selector);
    expect(new Set(await heights(".part-choice-row"))).toEqual(new Set([64]));
    expect(await heights(".part-group .part-row")).toEqual([52, 52, 52]);
    // Format and language choices are above the book list.
    await expect(sheet.getByRole("heading")).toHaveText(["Save series", "The Crossing", "For the books you add", "Not in your library · 3"]);
    const tops = await Promise.all(
      [
        sheet.getByRole("button", { name: "Close", exact: true }),
        sheet.getByRole("heading", { level: 1 }),
        sheet.getByRole("switch", { name: "Get the audiobooks" }),
        sheet.getByLabel("Preferred language"),
        sheet.getByRole("group", { name: "Quick selection" }),
        sheet.getByRole("group", { name: /^Not in your library/ }),
        sheet.getByRole("button", { name: "Save series and add 1 book", exact: true }),
      ].map(async (locator) => (await box(locator)).y),
    );
    expect([...tops].sort((a, b) => a - b)).toEqual(tops);
    await expect(sheet.getByText("Sonder searches for the selected formats and downloads matches to your server.", { exact: true })).toBeVisible();
    await noOverflow(page);
  };
  await page.goto("/#series/701");
  await page_(false);
  await page.mouse.move(0, 0);
  await settled(page);
  await page.screenshot({ path: `${OUT}/series-not-saved-phone.png`, fullPage: true });
  await saveButton(page).click();
  // Turning on an audiobook search explains how the server handles matches.
  await sheet.getByRole("switch", { name: "Get the audiobooks" }).click();
  await sheetMeasure();
  await settled(page);
  await page.screenshot({ path: `${OUT}/series-save-phone.png` });

  await page.setViewportSize({ width: 1440, height: 900 });
  await sheetMeasure();
  await settled(page);
  await page.screenshot({ path: `${OUT}/series-save-desktop.png` });
  // Leave the device's switch as it found it, and close without saving.
  await sheet.getByRole("switch", { name: "Get the audiobooks" }).click();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await page_(true);
  await settled(page);
  await page.screenshot({ path: `${OUT}/series-not-saved-desktop.png` });
  expect(await savedIds(page)).not.toContain("701");
});

test("choose a series from a catalogue book, retry, then add another title from the same book", async ({ page }) => {
  await connectAudiobookDb(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const posts: string[][] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/series") posts.push(request.postDataJSON().bookIds);
  });
  await page.route("**/api/discover/series/sr-expanse?*", (route) =>
    route.fulfill({ status: 502, json: { error: "Series temporarily unavailable." } }), { times: 1 });
  await page.goto("/#book/work-abdb-bk-leviathan");
  const book = page.getByRole("region", { name: "Book", exact: true });
  await expect(book.getByRole("button", { name: "Add to library", exact: true })).toBeVisible();
  await expect(book.getByRole("button", { name: "The Expanse · Book 1" })).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/book-choose-series-phone.png` });
  await book.getByRole("button", { name: "Choose books from this series" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText("temporarily unavailable");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await dialog.getByRole("button", { name: "Clear selection" }).click();
  await dialog.getByRole("checkbox", { name: "Leviathan Wakes Book 1", exact: true }).click();
  expect(posts).toEqual([]);
  await dialog.getByRole("button", { name: "Save series and add 1 book", exact: true }).click();
  await expect(page).toHaveURL(/#book\/work-abdb-bk-leviathan$/);
  await expect(page.getByText("Series saved · Added 1 book", { exact: true })).toBeVisible();
  await book.getByRole("button", { name: "Add more from this series" }).click();
  await expect(dialog.getByRole("heading", { name: "The Expanse" })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: /Leviathan Wakes/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "First missing book" }).click();
  await expect(dialog.getByRole("checkbox", { name: "Drive Book 0.1" })).toBeChecked();
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/book-series-picker-phone.png` });
  await dialog.getByRole("button", { name: "Add 1 book", exact: true }).click();
  await expect(page.getByText("Added 1 book", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/#book\/work-abdb-bk-leviathan$/);
  expect(posts).toEqual([["bk-leviathan"], ["bk-drive"]]);
});
