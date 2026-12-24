// @projects firefox, webkit-iphone-now-playing
// A browser that reports too short a length for a file (src/short-length.ts): opening the book paused keeps the saved
// place on this device and on the server, whatever length the server has; the player goes there once the length grows;
// playing on from the end of what there is leaves the place in Position history. The browser's length is the page's own
// answer here, cut to 32 s of a file of 640 s, so every browser reports the same.
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { openRead, showReadControls } from "./now-playing";

// The books' answer is routed: WebKit's requests pass page.route only without a service worker (#523).
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });

const PLACE = 113;
const SHORT = 32;
const works: string[] = [];
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const workId of works.splice(0))
    expect((await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

type Made = { recordingId: string; trackId: string; workId: string; duration: number };
const stored = async (page: Page, made: Made) =>
  (await (await page.request.get(`/api/progress/${encodeURIComponent(made.recordingId)}`)).json()).progress as { position: number; updatedAt: number };
const savePlace = async (page: Page, made: Made, position: number) => {
  const updatedAt = Math.max(Date.now(), ((await stored(page, made))?.updatedAt ?? 0) + 1);
  const data = { recordingId: made.recordingId, trackId: made.trackId, position, duration: made.duration, updatedAt };
  expect((await page.request.post("/api/progress", { data })).ok()).toBe(true);
};
/** What this device holds for the recording: its saved place and Position history. */
const onDevice = (page: Page, recordingId: string) =>
  page.evaluate(async (recordingId) => {
    const db = await new Promise<IDBDatabase>((done, fail) => {
      const request = indexedDB.open("sonder");
      request.onsuccess = () => done(request.result);
      request.onerror = () => fail(request.error);
    });
    const read = (table: string) =>
      new Promise<any>((done) => {
        const request = db.transaction(table).objectStore(table).get(recordingId);
        request.onsuccess = () => done(request.result);
      });
    const [progress, history] = [await read("progress"), await read("positionHistory")];
    db.close();
    return { place: progress?.position as number | undefined, history: (history?.entries ?? []).map((entry: any) => entry.position) as number[] };
  }, recordingId);
const element = (page: Page) =>
  page.evaluate(() => {
    const audio = ((window as any).__audio as HTMLAudioElement[]).find((a) => !!a.src);
    return { position: audio?.currentTime ?? -1, paused: audio?.paused ?? true };
  });

/** A book saved at PLACE, opened paused on its Read face while the browser says its file is SHORT seconds long. */
async function openedShort(page: Page, name: string, serverLength?: number): Promise<Made> {
  const title = `${name} ${randomUUID().slice(0, 8)}`;
  const response = await page.request.post("/api/import", {
    multipart: { title, author: "Short length QA", file: { name: "Chapter.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  const book = (await (await page.request.get("/api/books")).json()).find((b: any) => b.id === id);
  works.push(book.workId);
  const made: Made = { recordingId: book.recordingId, trackId: book.tracks[0].id, workId: book.workId, duration: book.tracks[0].duration };
  const epub = { name: "Companion.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title }) };
  expect((await page.request.post(`/api/ebooks/import?workId=${encodeURIComponent(book.workId)}`, { multipart: { file: epub } })).ok()).toBe(true);
  await savePlace(page, made, PLACE);
  if (serverLength !== undefined)
    await page.route("**/api/books", async (route) => {
      const answer = await route.fetch();
      const books = await answer.json();
      for (const b of books) if (b.recordingId === made.recordingId) b.tracks[0].duration = serverLength;
      await route.fulfill({ response: answer, json: books });
    });
  await page.addInitScript((short) => {
    const elements: HTMLAudioElement[] = [];
    Object.assign(window, { __audio: elements, __length: short });
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) { super(src); elements.push(this); }
    };
    const own = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "duration")!;
    Object.defineProperty(HTMLMediaElement.prototype, "duration", {
      configurable: true,
      get() { return Math.min(own.get!.call(this), (window as any).__length ?? Infinity); },
    });
  }, SHORT);
  await page.goto("/");
  await openRead(page);
  // The element stands at the end of what the browser says there is.
  await expect.poll(async () => (await element(page)).position).toBeCloseTo(SHORT - 0.1, 1);
  expect((await element(page)).paused).toBe(true);
  return made;
}
/** Leaves the page, which saves the place, and answers what the server then holds. */
async function afterLeaving(page: Page, made: Made) {
  await page.waitForTimeout(1000);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await page.waitForTimeout(1000);
  return (await stored(page, made)).position;
}

for (const [label, serverLength] of [["the right length", undefined], ["no length", 0], ["too long a length", 5000]] as const)
  test(`opened paused with too short a length, the book keeps its place on the server and the device; the server has ${label}`, async ({ page }) => {
    const made = await openedShort(page, "Short opened", serverLength);
    expect(await afterLeaving(page, made)).toBe(PLACE);
    const device = await onDevice(page, made.recordingId);
    expect(device.place ?? PLACE).toBe(PLACE);
    expect(device.history).toEqual([]);
    if (serverLength !== undefined) return;
    // Nor does the server take the wrong length for the file's.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    const book = (await (await page.request.get("/api/books")).json()).find((b: any) => b.recordingId === made.recordingId);
    expect(book.tracks[0].duration).toBeCloseTo(made.duration, 0);
  });

test("a length that grows brings the paused player to the saved place", async ({ page }) => {
  const made = await openedShort(page, "Short grows");
  await page.evaluate(() => {
    (window as any).__length = null;
    for (const audio of (window as any).__audio as HTMLAudioElement[]) if (audio.src) audio.dispatchEvent(new Event("durationchange"));
  });
  await expect.poll(async () => (await element(page)).position).toBeCloseTo(PLACE, 0);
  expect((await element(page)).paused).toBe(true);
  expect(await afterLeaving(page, made)).toBeCloseTo(PLACE, 0);
  expect((await onDevice(page, made.recordingId)).history).toEqual([]);
});

test("played with too short a length, it goes on from the end of it and the saved place is in Position history", async ({ page }) => {
  const made = await openedShort(page, "Short played");
  await showReadControls(page);
  await page.locator(".reader-player").getByRole("button", { name: "Play narration", exact: true }).click();
  await expect.poll(async () => (await onDevice(page, made.recordingId)).history).toEqual([PLACE]);
  await expect.poll(async () => (await stored(page, made)).position, { timeout: 15_000 }).toBeLessThan(PLACE - 1);
});

test("a later place from another device past too short a length is kept too", async ({ page }) => {
  const made = await openedShort(page, "Short elsewhere");
  await savePlace(page, made, 400);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(async () => (await onDevice(page, made.recordingId)).history.length).toBe(1);
  expect(await afterLeaving(page, made)).toBe(400);
  const device = await onDevice(page, made.recordingId);
  expect(device).toEqual({ place: 400, history: [PLACE] });
});

test("Back 30 seconds goes back from the saved place, not from the end of too short a length", async ({ page }) => {
  const made = await openedShort(page, "Short skip");
  await showReadControls(page);
  await page.locator(".reader-player").getByRole("button", { name: "Back 30 seconds", exact: true }).click();
  await expect.poll(async () => (await stored(page, made)).position).toBe(PLACE - 30);
});
