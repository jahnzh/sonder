// The Android app: next and previous on headphones, the lock screen and Bluetooth jump as the app's own buttons do.
// The service makes the jump (HeadphoneKeysTest in android/); here the page saves the place, keeps the undo entry
// and makes the jumps that leave a file.
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { nativeSeekBridge } from "./native-seek-fixture";

const importedWorks: string[] = [];
test.afterEach(async ({ page }) => {
  for (const workId of importedWorks.splice(0))
    expect((await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

/** Listens to a book of two files at `position`; with `kept` the service keeps that place once the page has opened. */
async function openPaused(page: Page, position: number, kept?: number) {
  const buffer = readFileSync("server/demo/alice-01.mp3");
  const imported = await page.request.post("/api/import", { multipart: {
    title: `Headphones ${randomUUID().slice(0, 8)}`, author: "Sonder test",
    file0: { name: "Track 1.mp3", mimeType: "audio/mpeg", buffer },
    file1: { name: "Track 2.mp3", mimeType: "audio/mpeg", buffer },
  } });
  expect(imported.ok()).toBe(true);
  const { id } = await imported.json();
  const read = async () => (await (await page.request.get("/api/books")).json()).find((book: any) => book.id === id);
  const book = await read();
  importedWorks.push(book.workId);
  const saved = await page.request.post("/api/progress", { data: {
    recordingId: book.recordingId, trackId: book.tracks[0].id, position, duration: 640, updatedAt: Date.now(),
  } });
  expect(saved.ok()).toBe(true);
  await page.addInitScript(nativeSeekBridge, false);
  await page.goto(`/#book/${encodeURIComponent(book.workId)}`);
  if (kept !== undefined) {
    await expect.poll(() => page.evaluate(() => (window as any).__nativeSeekFixture.checkpointReads)).toBeGreaterThan(0);
    await page.evaluate((checkpoint) => {
      Object.assign((window as any).__nativeSeekFixture, { checkpoint: { ...checkpoint, serverOrigin: location.origin, updatedAt: Date.now() } });
    }, { recordingId: book.recordingId, trackId: book.tracks[0].id, userId: 1, position: kept, duration: 640 });
  }
  await page.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
  const now = page.getByRole("dialog", { name: "Now playing", exact: true });
  await now.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(() => native(page)).toMatchObject({ currentTime: kept ?? position, paused: true });
  return {
    now, book,
    place: async () => { const { progress } = await read(); return [progress.trackId, Math.round(progress.position)]; },
  };
}

const native = (page: Page) => page.evaluate(() => ({ ...(window as any).__nativeSeekFixture.state }));
/** Several presses in one go, as fast as fingers make them. */
const press = (page: Page, ...jumps: number[]) =>
  page.evaluate((jumps) => { for (const seconds of jumps) (window as any).__nativeSeekFixture.jump(seconds); }, jumps);

test("a jump from headphones is saved and can be undone", async ({ page }) => {
  const { now, book, place } = await openPaused(page, 160);
  await press(page, 30, 30, 30, -30);
  await expect.poll(place).toEqual([book.tracks[0].id, 220]);
  await now.getByRole("button", { name: "Earlier positions", exact: true }).click();
  const history = page.getByRole("dialog", { name: "Position history", exact: true });
  const entries = history.locator(".position-history-entry");
  await expect(entries).toHaveCount(1);
  await entries.click();
  await expect.poll(place).toEqual([book.tracks[0].id, 160]);
});

test("quick jumps from headphones past the end of a file go on in the next one, and back", async ({ page }) => {
  const { book, place } = await openPaused(page, 630);
  await press(page, 30, 30);
  await expect.poll(place).toEqual([book.tracks[1].id, 50]);
  await expect.poll(async () => (await native(page)).currentTime).toBeCloseTo(50, 0);
  await press(page, -30, -30);
  await expect.poll(place).toEqual([book.tracks[0].id, 630]);
});

// The app swiped away while the book plays and opened again: its page holds no book, so the service made the jump.
test("a book opened after a jump the page did not hear starts at the place jumped to", async ({ page }) => {
  const { book, place } = await openPaused(page, 160, 300);
  await expect.poll(place).toEqual([book.tracks[0].id, 300]);
  await expect.poll(() => page.evaluate(() => (window as any).__nativeSeekFixture.checkpoint)).toBeUndefined();
});
