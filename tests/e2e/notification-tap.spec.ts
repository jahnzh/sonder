// @projects firefox
// The Android app: a tap on the media notification opens Now playing on the book that plays. The service and the tap
// itself are NotificationTapTest and MediaNotificationTest in android/; here the page is told of it.
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { nativeSeekBridge } from "./native-seek-fixture";

const importedWorks: string[] = [];
test.afterEach(async ({ page }) => {
  for (const workId of importedWorks.splice(0))
    expect((await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

/** A book saved at 160 s, and the app opened on the Library with the service's bridge. */
async function openApp(page: Page) {
  const title = `Notification ${randomUUID().slice(0, 8)}`;
  const imported = await page.request.post("/api/import", { multipart: {
    title, author: "Sonder test", file0: { name: "Track 1.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") },
  } });
  expect(imported.ok()).toBe(true);
  const { id } = await imported.json();
  const book = (await (await page.request.get("/api/books")).json()).find((entry: any) => entry.id === id);
  importedWorks.push(book.workId);
  const saved = await page.request.post("/api/progress", { data: {
    recordingId: book.recordingId, trackId: book.tracks[0].id, position: 160, duration: 640, updatedAt: Date.now(),
  } });
  expect(saved.ok()).toBe(true);
  await page.addInitScript(nativeSeekBridge, false);
  await page.goto("/#library");
  return { ...book, title } as { title: string; workId: string; recordingId: string; tracks: { id: string }[] };
}

const native = (page: Page) => page.evaluate(() => {
  const { state, loads } = (window as any).__nativeSeekFixture;
  return { paused: state.paused, at: Math.round(state.currentTime), loads: loads.length };
});
const tap = (page: Page, recordingId: string, playing: boolean) => expect
  .poll(() => page.evaluate(([id, playing]) => (window as any).__nativeSeekFixture.tap(id, playing), [recordingId, playing] as const))
  .toBe(true);
const shows = async (page: Page, book: { title: string; workId: string }) => {
  const now = page.getByRole("dialog", { name: "Now playing", exact: true });
  await expect(now.getByRole("heading", { name: book.title, exact: true })).toBeVisible();
  expect(await page.evaluate(() => decodeURIComponent(location.hash))).toBe(`#listen/${book.workId}`);
};

test("the page that plays the book shows it, and playback is left alone", async ({ page }) => {
  const book = await openApp(page);
  await page.goto(`/#book/${encodeURIComponent(book.workId)}`);
  await page.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
  await shows(page, book);
  await expect.poll(() => native(page)).toEqual({ paused: false, at: 160, loads: 1 });
  await page.goto("/#library");
  await expect(page.getByRole("dialog", { name: "Now playing", exact: true })).toHaveCount(0);
  await tap(page, book.recordingId, true);
  await shows(page, book);
  expect(await native(page)).toEqual({ paused: false, at: 160, loads: 1 });
});

// The app swiped away while the book plays: the page is new and holds no book, and the service kept the place.
test("a page that holds no book goes on with the one that plays, from the place kept at the tap", async ({ page }) => {
  const book = await openApp(page);
  await page.evaluate((checkpoint) => {
    Object.assign((window as any).__nativeSeekFixture, { checkpoint: { ...checkpoint, serverOrigin: location.origin, updatedAt: Date.now() + 1000 } });
  }, { recordingId: book.recordingId, trackId: book.tracks[0].id, userId: 1, position: 300, duration: 640 });
  await tap(page, book.recordingId, true);
  await shows(page, book);
  await expect.poll(() => native(page)).toEqual({ paused: false, at: 300, loads: 1 });
});

/** The service keeps a place, `ahead` ms after now. */
const keeps = (page: Page, book: { recordingId: string; tracks: { id: string }[] }, position: number, ahead = 1000) =>
  page.evaluate(({ ahead, ...checkpoint }) => {
    Object.assign((window as any).__nativeSeekFixture, { checkpoint: { ...checkpoint, serverOrigin: location.origin, updatedAt: Date.now() + ahead } });
  }, { recordingId: book.recordingId, trackId: book.tracks[0].id, userId: 1, position, duration: 640, ahead });
const kept = (page: Page) => page.evaluate(() => (window as any).__nativeSeekFixture.checkpoint ?? null);

// The app opened by its icon while the service plays on: the page read the place at its start, and the listener looks
// around for a while before pressing Play. Each way to start the book takes the place of then.
for (const [name, start] of [
  ["the mini player", (page: Page) => page.locator(".player-dock").getByRole("button", { name: "Play", exact: true }).click()],
  ["the Library's card", (page: Page, title: string) => page.getByRole("region", { name: "Continue", exact: true })
    .filter({ hasText: title }).getByRole("button", { name: "Play", exact: true }).click()],
  ["Listen on the Book page", async (page: Page, _: string, workId: string) => {
    await page.evaluate((id) => { location.hash = `#book/${encodeURIComponent(id)}`; }, workId);
    await page.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
  }],
] as const) {
  test(`${name} goes on from where the service is, not from where it was when the page opened`, async ({ page }) => {
    const book = await openApp(page);
    await expect(page.locator(".library-page").getByText(book.title).first()).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as any).__nativeSeekFixture.checkpointReads)).toBeGreaterThan(0);
    await keeps(page, book, 300);
    await start(page, book.title, book.workId);
    await expect.poll(() => native(page)).toEqual({ paused: false, at: 300, loads: 1 });
  });
}

test("a service that does not tell its place holds a start up for a second at most", async ({ page }) => {
  const book = await openApp(page);
  await expect(page.locator(".library-page").getByText(book.title).first()).toBeVisible();
  await page.evaluate(() => { (window as any).__nativeSeekFixture.checkpointHangs = true; });
  await page.locator(".player-dock").getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => native(page), { timeout: 4000 }).toEqual({ paused: false, at: 160, loads: 1 });
});

// The service knows where its player stands, not that the page holds another place for the book.
const progress = async (page: Page, id: string) =>
  Math.round((await (await page.request.get(`/api/progress/${encodeURIComponent(id)}`)).json()).progress.position);
const comesBack = (page: Page) => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });

test("a tap does not replace a place past the file's reported length by where the player stands", async ({ page }) => {
  const book = await openApp(page);
  await page.evaluate(() => { (window as any).__nativeSeekFixture.state.duration = 100; });
  await page.evaluate((id) => { location.hash = `#listen/${encodeURIComponent(id)}`; }, book.workId);
  await expect.poll(() => native(page)).toEqual({ paused: true, at: 100, loads: 1 });
  await keeps(page, book, 99.9);
  await comesBack(page);
  await expect.poll(() => kept(page)).toBeNull();
  await page.waitForTimeout(500);
  expect(await progress(page, book.recordingId)).toBe(160);
});

test("a tap does not replace another device's place while the page has not heard of it", async ({ page }) => {
  const book = await openApp(page);
  await expect(page.locator(".library-page").getByText(book.title).first()).toBeVisible();
  await page.route("**/api/progress/*", (route) => route.abort());
  await page.evaluate((id) => { location.hash = `#listen/${encodeURIComponent(id)}`; }, book.workId);
  await expect.poll(() => native(page)).toEqual({ paused: true, at: 160, loads: 1 });
  expect((await page.request.post("/api/progress", { data: {
    recordingId: book.recordingId, trackId: book.tracks[0].id, position: 400, duration: 640, updatedAt: Date.now() + 500,
  } })).ok()).toBe(true);
  await keeps(page, book, 160);
  await comesBack(page);
  await expect.poll(() => kept(page)).toBeNull();
  await page.waitForTimeout(500);
  expect(await progress(page, book.recordingId)).toBe(400);
});

test("a page that holds no book shows the paused one, and does not play it", async ({ page }) => {
  const book = await openApp(page);
  await tap(page, book.recordingId, false);
  await shows(page, book);
  await expect.poll(() => native(page)).toEqual({ paused: true, at: 160, loads: 1 });
});

test("a tap for a book this account does not have opens nothing, also not once another book plays", async ({ page }) => {
  const book = await openApp(page);
  await expect(page.locator(".library-page").getByText(book.title).first()).toBeVisible();
  await tap(page, "a-recording-of-another-account", true);
  await page.locator(".player-dock").getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await native(page)).paused).toBe(false);
  await expect(page.getByRole("dialog", { name: "Now playing", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => location.hash)).toBe("#library");
});

test("a tap while signed out is not kept for whoever signs in", async ({ page }) => {
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { required: true, authenticated: false, user: null } }));
  await page.route("**/api/auth/login", (route) => route.fulfill({ json: { ok: true, token: "fixture" } }));
  const book = await openApp(page);
  await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  // Something listens here too, so the plugin does not keep the tap.
  await tap(page, book.recordingId, true);
  await page.unroute("**/api/auth/status");
  await page.getByLabel("Password", { exact: true }).fill("fixture");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".library-page").getByText(book.title).first()).toBeVisible();
  expect(await native(page)).toEqual({ paused: true, at: 0, loads: 0 });
  await expect(page.getByRole("dialog", { name: "Now playing", exact: true })).toHaveCount(0);
});
