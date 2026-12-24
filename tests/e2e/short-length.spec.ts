// @projects firefox, webkit-iphone-now-playing
// A browser that reports too short a length for a file (src/short-length.ts): opening the book paused keeps the saved
// place on this device and on the server, whatever length the server has; the player goes there once the length grows;
// playing on from the end of what there is leaves the place in Position history. The browser's length is the page's own
// answer here, cut to 32 s of a file of 640 s, so every browser reports the same.
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { listenFace, openRead, showReadControls } from "./now-playing";
import { nativeSeekBridge } from "./native-seek-fixture";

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

type Made = { recordingId: string; trackId: string; workId: string; duration: number; tracks: string[] };
const stored = async (page: Page, made: Made) =>
  (await (await page.request.get(`/api/progress/${encodeURIComponent(made.recordingId)}`)).json()).progress as { position: number; trackId: string; updatedAt: number };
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
    const native = (window as any).__nativeSeekFixture?.state;
    if (native) return { position: native.currentTime as number, paused: native.paused as boolean };
    const audio = ((window as any).__audio as HTMLAudioElement[]).find((a) => !!a.src);
    return { position: audio?.currentTime ?? -1, paused: audio?.paused ?? true };
  });

/** An audiobook of `files` files, saved at `place` in the first. */
async function savedBook(page: Page, name: string, place: number, files = 1): Promise<Made & { title: string }> {
  const title = `${name} ${randomUUID().slice(0, 8)}`;
  const mp3 = (n: number) => ({ name: `Chapter ${n + 1}.mp3`, mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") });
  const response = await page.request.post("/api/import", {
    multipart: { title, author: "Short length QA", ...Object.fromEntries(Array.from({ length: files }, (_, n) => [`file${n}`, mp3(n)])) },
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  const book = (await (await page.request.get("/api/books")).json()).find((b: any) => b.id === id);
  works.push(book.workId);
  const tracks = book.tracks.map((track: any) => track.id);
  const made = { title, recordingId: book.recordingId, trackId: tracks[0], workId: book.workId, duration: book.tracks[0].duration, tracks };
  await savePlace(page, made, place);
  return made;
}
/** A book saved at `place`, opened paused on its Read face while the browser says every file is SHORT seconds long. */
async function openedShort(page: Page, name: string, { serverLength, files, android, place = PLACE }: { serverLength?: number; files?: number; android?: boolean; place?: number } = {}): Promise<Made> {
  const made = await savedBook(page, name, place, files);
  const epub = { name: "Companion.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title: made.title }) };
  expect((await page.request.post(`/api/ebooks/import?workId=${encodeURIComponent(made.workId)}`, { multipart: { file: epub } })).ok()).toBe(true);
  if (serverLength !== undefined)
    await page.route("**/api/books", async (route) => {
      const answer = await route.fetch();
      const books = await answer.json();
      for (const b of books) if (b.recordingId === made.recordingId) b.tracks[0].duration = serverLength;
      await route.fulfill({ response: answer, json: books });
    });
  if (android) {
    await page.addInitScript(nativeSeekBridge, false);
    await page.addInitScript((short) => { (window as any).__nativeSeekFixture.state.duration = short; }, SHORT);
  } else await page.addInitScript((short) => {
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
/** From the Read face to Listen. */
async function openListenFace(page: Page) {
  await showReadControls(page);
  await page.locator(".now-playing-screen .reader-topbar").getByRole("radio", { name: "Listen", exact: true }).click();
  await expect(listenFace(page)).toBeVisible();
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
    const made = await openedShort(page, "Short opened", { serverLength });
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

// The held place is the place left, wherever the player goes next.
test("another file of the book leaves the held place in Position history, and starts at its own place", async ({ page }) => {
  const made = await openedShort(page, "Short next file", { files: 2 });
  await openListenFace(page);
  await listenFace(page).getByRole("button", { name: /^Chapters / }).click();
  await page.getByRole("list", { name: "Chapters", exact: true }).getByRole("button").nth(1).click();
  await expect.poll(async () => (await onDevice(page, made.recordingId)).history).toEqual([PLACE]);
  await expect.poll(async () => (await stored(page, made)).trackId, { timeout: 15_000 }).toBe(made.tracks[1]);
  expect((await stored(page, made)).position).toBeLessThan(SHORT);
});

test("another book leaves the held place in Position history and on the server, and starts at its own place", async ({ page }) => {
  const other = await savedBook(page, "Short other", 10);
  const made = await openedShort(page, "Short first");
  await page.evaluate((hash) => { location.hash = hash; }, `#book/${encodeURIComponent(other.workId)}`);
  await page.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
  await expect.poll(async () => (await element(page)).paused).toBe(false);
  await expect.poll(async () => (await element(page)).position).toBeGreaterThan(10);
  expect((await element(page)).position).toBeLessThan(25);
  await expect.poll(async () => (await onDevice(page, made.recordingId)).history).toEqual([PLACE]);
  expect((await onDevice(page, other.recordingId)).history).toEqual([]);
  expect((await stored(page, made)).position).toBe(PLACE);
});

test("Plays from keeps the held place, without an entry in Position history", async ({ page }) => {
  const made = await openedShort(page, "Short source");
  await openListenFace(page);
  await listenFace(page).getByRole("button", { name: "Plays from", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Plays from", exact: true });
  await picker.getByRole("radio", { name: "Server copy", exact: true }).click();
  await expect(listenFace(page).getByRole("button", { name: "Plays from", exact: true })).toHaveText("Server copy");
  await expect.poll(async () => (await element(page)).position).toBeCloseTo(SHORT - 0.1, 1);
  expect(await afterLeaving(page, made)).toBe(PLACE);
  expect((await onDevice(page, made.recordingId)).history).toEqual([]);
});

// `durationchange` comes before `loadedmetadata`: the new file's length must not bring the old file's place with it.
test("a held place is never taken for the place in the next file, also when that file's length covers it", async ({ page }) => {
  const made = await openedShort(page, "Short then whole", { files: 2 });
  await openListenFace(page);
  await page.evaluate(() => { (window as any).__length = null; });
  await listenFace(page).getByRole("button", { name: /^Chapters / }).click();
  await page.getByRole("list", { name: "Chapters", exact: true }).getByRole("button").nth(1).click();
  await expect.poll(async () => (await stored(page, made)).trackId, { timeout: 15_000 }).toBe(made.tracks[1]);
  expect((await stored(page, made)).position).toBeLessThan(SHORT);
  expect((await element(page)).position).toBeLessThan(SHORT);
});

for (const serverLength of [SHORT, 100])
  test(`Forward 30 seconds goes on from the held place in the same file when the server says ${serverLength} s too`, async ({ page }) => {
    const made = await openedShort(page, "Short forward", { serverLength, files: 2 });
    await showReadControls(page);
    await page.locator(".reader-player").getByRole("button", { name: "Forward 30 seconds", exact: true }).click();
    await expect.poll(async () => (await stored(page, made)).position).toBe(PLACE + 30);
    expect((await stored(page, made)).trackId).toBe(made.trackId);
  });

// Browsers read the end of a file some hundredths of a second apart: a place just past the end is the end.
test("Forward 30 seconds from a place just past the end of a file goes to the next file", async ({ page }) => {
  const made = await openedShort(page, "Short end", { serverLength: SHORT, files: 2, place: SHORT + 0.05 });
  await showReadControls(page);
  await page.locator(".reader-player").getByRole("button", { name: "Forward 30 seconds", exact: true }).click();
  await expect.poll(async () => (await stored(page, made)).position, { timeout: 15_000 }).not.toBe(SHORT + 0.05);
  expect(await stored(page, made)).toMatchObject({ trackId: made.tracks[1] });
  expect((await stored(page, made)).position).toBeCloseTo(30, 0);
});

test("a headphone jump in the Android app leaves the held place in Position history", async ({ page }) => {
  const made = await openedShort(page, "Short headphones", { android: true });
  await page.evaluate(() => (window as any).__nativeSeekFixture.jump(-30));
  await expect.poll(async () => (await onDevice(page, made.recordingId)).history).toEqual([PLACE]);
  await expect.poll(async () => (await stored(page, made)).position).toBeCloseTo(SHORT - 30.1, 1);
});
