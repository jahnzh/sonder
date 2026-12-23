// @projects firefox, webkit-iphone-now-playing
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { longBookFixture } from "../long-book-fixture";
import { readerFixture } from "../reader-fixture";
import { highlightShown } from "./reader-view";
import { gotoRead } from "./read-face";
import { installScrollMode, bookWith, narrateAt, band, counted, toEnd } from "./prepared-book";
// The reading view in scroll mode when the server does not answer (split from prepared-view.spec.ts, #908): what it asks
// again, what its foot says, and Retry.
test.use({ serviceWorkers: "block" });
installScrollMode(test);

// A failed request must never become a stream of requests (review of #828): one open reader asking 500 times a second
// would use up the account's request limit, and a refusal for that limit is itself a failed request.
const partRequests = (requests: ReturnType<typeof counted>, part: number) => requests.of(new RegExp(`/prepared/[0-9a-f]+/parts/${part}$`)).length;
const footError = (page: Page) => page.locator(".reader-room .reader-player > .reader-message").getByRole("alert");
/**
 * Forgets what this device stored of the user's state of a book at its last open (`reader-state:<id>`, and the
 * details the earlier reader stored, `reader-book:<id>`): since #805 the reader opens with them when the server does not
 * answer, so a device that has them never says the book could not be loaded for that. Run on a page of the app's
 * origin with no app open, which would store them again.
 */
const forgetStoredState = (page: Page, ebook: string) =>
  page.evaluate(
    (ebook) =>
      new Promise<void>((done, fail) => {
        const open = indexedDB.open("sonder");
        open.onerror = () => fail(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("preferences", "readwrite");
          for (const key of [`reader-state:${ebook}`, `reader-book:${ebook}`]) tx.objectStore("preferences").delete(key);
          tx.oncomplete = () => {
            open.result.close();
            done();
          };
          tx.onerror = () => fail(tx.error);
        };
      }),
    ebook,
  );

test("a part that always fails is asked for three times, then the foot says so and Retry loads it", async ({ page }) => {
  test.setTimeout(60_000);
  // Following is off here (Settings › Playback), as in "reading far": the fixture's book has a reading sync map, and a
  // reader that follows lands on the narrated sentence once the map has answered. On a loaded host that was after the
  // scroll to the end below: the view went back to the top, the failed part's answer was one nobody waited for any
  // more, and no message was owed (#861).
  await page.addInitScript(() => localStorage.setItem("sonder-follow-narration", "off"));
  const { ebook } = await bookWith(page, `Failing part ${randomUUID()}`, await longBookFixture({ chapters: 12, sentences: 400, title: `Failing part ${randomUUID()}` }));
  const manifest = await (await page.request.get(`/api/reader/${ebook}/prepared`)).json();
  expect(manifest.parts.length).toBeGreaterThan(3);
  let failing = true;
  await page.route(/\/prepared\/[0-9a-f]+\/parts\/1$/, (route) => (failing ? route.fulfill({ status: 500, json: { error: "The server's own sentence." } }) : route.continue()));
  const requests = counted(page);
  await gotoRead(page, ebook);
  await expect(band(page).locator(".prepared-part").first()).toBeVisible();
  await toEnd(page);
  // Three attempts with their waits (1 s, 3 s), and then no more, however long the reader stays and scrolls.
  await expect(footError(page)).toHaveText("This part of the book could not be loaded.", { timeout: 15000 });
  expect(partRequests(requests, 1)).toBe(3);
  // Up a little and down to the end again, twice: each is a scroll towards the missing part.
  for (let turn = 0; turn < 2; turn++) {
    await band(page).locator(".prepared-scroll").evaluate((scroller) => scroller.scrollBy(0, -900));
    await page.waitForTimeout(300);
    await toEnd(page);
    await page.waitForTimeout(1200);
  }
  expect(partRequests(requests, 1)).toBe(3);
  expect(await band(page).getAttribute("data-parts")).toBe("0");
  // The view itself stopped: it was told of the failure once, and scrolling towards the missing part does not make
  // it ask the failure it keeps again and again.
  expect(await band(page).getAttribute("data-load-failures")).toBe("1");
  // Retry asks again; the part arrives and the message leaves.
  failing = false;
  await page.locator(".reader-room .reader-message").getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(async () => (await band(page).getAttribute("data-parts"))!.split(",").includes("1")).toBe(true);
  await expect(footError(page)).toHaveCount(0);
  expect(partRequests(requests, 1)).toBe(4);
});

test("a part answered with 429 is not asked for again by itself", async ({ page }) => {
  // Following is off, as in the test above (#861).
  await page.addInitScript(() => localStorage.setItem("sonder-follow-narration", "off"));
  const { ebook } = await bookWith(page, `Limited part ${randomUUID()}`, await longBookFixture({ chapters: 12, sentences: 400, title: `Limited part ${randomUUID()}` }));
  await page.route(/\/prepared\/[0-9a-f]+\/parts\/1$/, (route) => route.fulfill({ status: 429, headers: { "Retry-After": "60" }, json: { error: "Rate limit exceeded, retry in 1 minute" } }));
  const requests = counted(page);
  await gotoRead(page, ebook);
  await expect(band(page).locator(".prepared-part").first()).toBeVisible();
  await toEnd(page);
  await expect(footError(page)).toHaveText("This part of the book could not be loaded.", { timeout: 15000 });
  await toEnd(page);
  await page.waitForTimeout(5000);
  expect(partRequests(requests, 1)).toBe(1);
});

const READER_FAILURE = { status: 503, json: { error: "The server's own sentence." } };
const statePath = (ebook: string) => new RegExp(`/api/reader/${ebook}/state$`);
/** An open that the server answers, which stores what the user saved on this device. */
async function openOnce(page: Page, ebook: string) {
  await gotoRead(page, ebook);
  await expect(band(page).locator(".prepared-text p").first()).toBeVisible({ timeout: 20000 });
}
test("a saved place the server does not answer for is taken from this device: the book opens while the three tries go on, and says nothing (#805)", async ({ page }) => {
  const { ebook } = await bookWith(page, `Stored state ${randomUUID()}`, await readerFixture({ title: `Stored state ${randomUUID()}` }));
  await openOnce(page, ebook);
  let asked = 0;
  await page.route(statePath(ebook), (route) => {
    asked++;
    return route.fulfill(READER_FAILURE);
  });
  await page.goto("/api/health");
  await openOnce(page, ebook);
  await expect(footError(page)).toHaveCount(0);
  // The book opens after 2 s; the tries end later (#1080).
  await expect.poll(() => asked, { timeout: 10000 }).toBe(3);
});
for (const what of ["the manifest", "the saved place", "the first part"] as const)
  test(`a book of which ${what} cannot be loaded says so in the foot after three tries, in the reader's words`, async ({ page }) => {
    const { ebook } = await bookWith(page, `Failing book ${randomUUID()}`, await readerFixture({ title: `Failing book ${randomUUID()}` }));
    const pattern = {
      "the manifest": new RegExp(`/api/reader/${ebook}/prepared$`),
      "the saved place": statePath(ebook),
      "the first part": /\/prepared\/[0-9a-f]+\/parts\/0$/,
    }[what];
    if (what === "the saved place") {
      // A device that has not stored it, as one that never opened the book, cannot open it without the server.
      await openOnce(page, ebook);
      await page.goto("/api/health");
      await forgetStoredState(page, ebook);
    }
    let failing = true;
    let asked = 0;
    await page.route(pattern, (route) => {
      asked++;
      return failing ? route.fulfill(READER_FAILURE) : route.continue();
    });
    await page.goto("/api/health");
    await gotoRead(page, ebook);
    await expect(footError(page), what).toHaveText("This book could not be loaded.", { timeout: 20000 });
    await expect(page.locator(".reader-room")).not.toContainText("The server's own sentence.");
    await page.waitForTimeout(2500);
    // Playback warming asks for the same manifest as the reader: the two share the request and its three attempts.
    expect(asked, what).toBeLessThanOrEqual(what === "the manifest" ? 6 : 3);
    expect(asked, what).toBeGreaterThanOrEqual(3);
    failing = false;
    await page.locator(".reader-room .reader-message").getByRole("button", { name: "Retry", exact: true }).click();
    await expect(band(page).locator(".prepared-text p").first(), what).toBeVisible({ timeout: 20000 });
    await expect(footError(page)).toHaveCount(0);
  });

test("a chapter chosen while the book is opening whose part cannot be loaded says so, and Retry shows that chapter", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("sonder-follow-narration", "off"));
  const title = `Chosen and failing ${randomUUID()}`;
  const { ebook, sentences } = await bookWith(page, title, await longBookFixture({ chapters: 12, sentences: 400, title }));
  const manifest = await (await page.request.get(`/api/reader/${ebook}/prepared`)).json();
  const last = manifest.parts.length - 1;
  expect(last).toBeGreaterThan(1);
  // The saved place is in the book's first part, the chapter chosen in its last.
  const [first, chosen] = [sentences.sections[0], sentences.sections.at(-1)];
  expect((await page.request.put(`/api/reader/${ebook}/progress`, { data: { locator: { section: first.index, paragraphId: first.paragraphs[3].id, quote: first.paragraphs[3].text, progression: 0 }, baseRevision: 0, eventId: `failing-${randomUUID()}`, deviceId: "another-device", updatedAt: Date.now(), origin: "reading" } })).ok()).toBe(true);
  // Every part is held until the chapter is chosen; then only the chapter's own part fails.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let failing = true;
  await page.route(/\/prepared\/[0-9a-f]+\/parts\/\d+$/, async (route) => {
    await held;
    const fails = failing && route.request().url().endsWith(`/parts/${last}`);
    await (fails ? route.fulfill({ status: 500, json: { error: "The server's own sentence." } }) : route.continue()).catch(() => {});
  });
  const requests = counted(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoRead(page, ebook);
  await expect.poll(() => partRequests(requests, 0)).toBe(1);
  const chapter = page.locator(".reader-room").getByLabel("Contents sidebar").getByRole("button", { name: chosen.title.trim(), exact: true });
  await chapter.click();
  release();
  // The opening gave way to the chapter, so nothing is on the page: after its three attempts the foot says so.
  await expect(footError(page)).toHaveText("This book could not be loaded.", { timeout: 15000 });
  expect(partRequests(requests, last)).toBe(3);
  expect(await band(page).getAttribute("data-parts")).toBeFalsy();
  // Retry shows the chapter chosen, not the saved place.
  failing = false;
  await page.locator(".reader-room .reader-message").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(chapter).toHaveAttribute("aria-current", "location");
  await expect(band(page).getByRole("heading", { name: chosen.title.trim(), exact: true })).toBeVisible();
  await expect(footError(page)).toHaveCount(0);
});

for (const how of ["Retry", "a choice once the server answers"] as const)
  test(`after an opening that failed, a chapter shown by ${how} leaves the reader open: the narration is followed and marked`, async ({ page }) => {
    const title = `Failed opening ${randomUUID()}`;
    const { book, ebook, sentences, map } = await bookWith(page, title, await longBookFixture({ chapters: 4, sentences: 60, title }), (sections, recording) => [
      { section: sections.sections[0].index, trackId: recording.tracks[0].id, start: 0, duration: 300 },
    ]);
    // The text is prepared before the reader opens, and a failed part is asked for again at once: what is waited for
    // below is the reader, not the server's work or the time between the attempts.
    expect((await page.request.get(`/api/reader/${ebook}/prepared`)).ok()).toBe(true);
    await page.addInitScript(() => { (window as any).__sonderLoadWaits = [50, 50]; });
    const narrated = map.intervals.filter((interval: any) => interval.section === sentences.sections[0].index).sort((a: any, b: any) => a.start - b.start)[20];
    await narrateAt(page, book, narrated.start + 0.5);
    let failing = true;
    await page.route(/\/prepared\/[0-9a-f]+\/parts\/\d+$/, (route) => (failing ? route.fulfill({ status: 500, json: { error: "The server's own sentence." } }) : route.continue()));
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoRead(page, ebook);
    const room = page.locator(".reader-room");
    const message = room.locator(".reader-message");
    await expect(footError(page)).toHaveText("This book could not be loaded.", { timeout: 15000 });
    const chosen = sentences.sections.at(-1);
    const chapter = room.getByLabel("Contents sidebar").getByRole("button", { name: chosen.title.trim(), exact: true });
    if (how === "Retry") {
      // The message of the opening is put away, so that the next one is the chapter's.
      await message.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(footError(page)).toHaveCount(0);
      await chapter.click();
      await expect(footError(page)).toHaveText("This book could not be loaded.", { timeout: 15000 });
      failing = false;
      await message.getByRole("button", { name: "Retry", exact: true }).click();
    } else {
      failing = false;
      await chapter.click();
    }
    await expect(band(page).getByRole("heading", { name: chosen.title.trim(), exact: true })).toBeVisible();
    await expect(footError(page)).toHaveCount(0);
    // Back to narration shows the narrated sentence and marks it, as in a book that opened at once.
    await room.locator(".reader-back-narration").click();
    await expect(room).toHaveAttribute("data-current-passage", narrated.paragraphId);
    await expect.poll(() => highlightShown(room)).toBe(true);
  });

test("without a connection the reader says in its own words that this view needs one", async ({ page, context }) => {
  const { book, ebook } = await bookWith(page, `Offline ${randomUUID()}`, await readerFixture({ title: `Offline ${randomUUID()}` }));
  // The app is loaded and the book chosen; then the connection goes and Read is opened.
  await gotoRead(page, ebook);
  await expect(band(page).locator(".prepared-text p").first()).toBeVisible();
  await page.goto("/#library");
  await expect(page.locator("nav[aria-label='Main']").first()).toBeVisible();
  await page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
  // That open stored what the user saved on this device, which the reader takes without an answer (#805), and the
  // browser keeps the manifest and the parts it fetched in its own cache, which Firefox offline may answer even the
  // `no-cache` manifest from: with the state stored the book can read there (it did in the 25 Nov check). Here the
  // device holds no state of the book, as one that never opened it, and the reader needs the server for it.
  await page.goto("/api/health");
  await forgetStoredState(page, ebook);
  await page.goto("/#library");
  await expect(page.locator("nav[aria-label='Main']").first()).toBeVisible();
  await context.setOffline(true);
  try {
    await page.reload().catch(() => {});
    await context.setOffline(false);
    await page.goto("/#library");
    await expect(page.locator("nav[aria-label='Main']").first()).toBeVisible();
    await context.setOffline(true);
    await page.evaluate((workId) => { location.hash = `#read/${encodeURIComponent(workId)}`; }, book.workId);
    await expect(footError(page)).toHaveText("No connection. This book is not on this device.", { timeout: 20000 });
    await expect(page.locator(".reader-room")).not.toContainText(/Failed to fetch|NetworkError/);
    // Back online, Retry opens the book.
    await context.setOffline(false);
    await page.locator(".reader-room .reader-message").getByRole("button", { name: "Retry", exact: true }).click();
    await expect(band(page).locator(".prepared-text p").first()).toBeVisible({ timeout: 20000 });
  } finally {
    await context.setOffline(false);
  }
});
