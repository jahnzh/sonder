// @projects firefox
// A paused player picks up a newer place saved on another device (#773): two browser contexts of one account on one
// recording. Context A is paused, context B saves a later place, and A, coming into view or pressing play (the dock's
// button or Media Session's play from the lock screen or headphones), lands on B's place while the server keeps it.
// A playing player and a paused one whose own save is newer are not moved; offline or with a slow server, play resumes
// from the local place within about 1.5 s and the queued saves stay as they were.
import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { playFromLibrary } from "./library-play";
import { listenFace, openListen } from "./now-playing";

test.use({ serviceWorkers: "block" });
const OUT = "OUT";
type Release = { title: string; id: string; recordingId: string; workId: string; tracks: string[] };
const made: string[] = [];
const contexts: BrowserContext[] = [];
test.afterEach(async ({ page }) => {
  for (const context of contexts.splice(0)) await context.close();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const workId of made.splice(0))
    expect((await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

async function instrument(page: Page) {
  await page.addInitScript(() => {
    const elements: HTMLAudioElement[] = [];
    (window as any).__audioElements = elements;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) {
        super(src);
        elements.push(this);
        this.addEventListener("playing", () => heard.push({ src: this.src, position: this.currentTime }));
      }
    };
    // When play() is called and from where: a resume's wait is measured from the press to this call.
    const plays: { at: number; position: number }[] = [];
    (window as any).__plays = plays;
    // Where each file's sound begins: the place at every `playing`, with the file it is in.
    const heard: { src: string; position: number }[] = [];
    (window as any).__heard = heard;
    // When the player read the server's place for a recording (GET /api/progress/<id>), for a resume's order check.
    const progressReads: number[] = [];
    (window as any).__progressReads = progressReads;
    const nativeFetch = window.fetch;
    window.fetch = function (this: typeof globalThis, input: RequestInfo | URL, init?: RequestInit) {
      const url = String(input instanceof Request ? input.url : input);
      if (/\/api\/progress\/[^/?]+/.test(url) && (init?.method ?? "GET") === "GET") progressReads.push(performance.now());
      return nativeFetch.call(this, input, init);
    } as typeof window.fetch;
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      plays.push({ at: performance.now(), position: this.currentTime });
      return nativePlay.call(this);
    };
    const handlers: Record<string, any> = {};
    (window as any).__mediaHandlers = handlers;
    if ("mediaSession" in navigator) {
      const native = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
      navigator.mediaSession.setActionHandler = (action, handler) => {
        handlers[action] = handler;
        native(action, handler);
      };
    }
  });
}
const audioState = (page: Page) =>
  page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find((a) => !!a.src)!;
    return { position: audio.currentTime, paused: audio.paused, src: audio.src };
  });
/** The place of the file in the player; -1 while the book is still being opened. */
const openedAt = (page: Page) =>
  page.evaluate(() => ((window as any).__audioElements as HTMLAudioElement[]).find((a) => !!a.src)?.currentTime ?? -1);
const setPosition = (page: Page, value: number) =>
  page.evaluate((value) => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find((a) => !!a.src)!;
    audio.currentTime = value;
    audio.dispatchEvent(new Event("timeupdate"));
  }, value);
/** The app comes back into view (the page is visible already; the event is what a return to it raises). */
const comeIntoView = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
/** Media Session's play: the lock screen's or the headphones' button, without the app in view. */
const remotePlay = (page: Page) => page.evaluate(() => (window as any).__mediaHandlers.play({ action: "play" }));
const dock = (page: Page) => page.locator(".player-dock");

async function importRelease(page: Page): Promise<Release> {
  const title = `Catch up ${randomUUID().slice(0, 8)}`;
  const audio = readFileSync("server/demo/alice-01.mp3");
  const form = new FormData();
  form.append("title", title);
  form.append("author", "Paused catch-up QA");
  // Two files of the demo chapter (640 s each): a place another device saved can be on the other track.
  for (const name of ["01 Chapter.mp3", "02 Chapter.mp3"]) form.append("file", new Blob([audio], { type: "audio/mpeg" }), name);
  const response = await page.request.post("/api/import", { multipart: form });
  expect(response.ok(), await response.text()).toBe(true);
  const id = (await response.json()).id;
  const book = (await (await page.request.get("/api/books")).json()).find((b: any) => b.id === id);
  made.push(book.workId);
  expect(book.tracks.length).toBe(2);
  return { title, id, recordingId: book.recordingId, workId: book.workId, tracks: book.tracks.map((t: any) => t.id) };
}
async function serverPlace(page: Page, release: Release) {
  const answer = await (await page.request.get(`/api/progress/${encodeURIComponent(release.recordingId)}`)).json();
  return answer.progress as { trackId: string; position: number; updatedAt: number } | null;
}
async function deviceB(browser: Browser) {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  contexts.push(context);
  const page = await context.newPage();
  await instrument(page);
  return page;
}
/** Plays the release on a device, moves to `at` while playing and pauses there: the pause saves the place. */
async function listenAndPause(page: Page, release: Release, at: number) {
  await page.goto("/");
  await playFromLibrary(page, release.title);
  const pause = dock(page).getByRole("button", { name: "Pause", exact: true });
  await expect(pause).toBeVisible();
  await setPosition(page, at);
  await expect.poll(async () => (await audioState(page)).position).toBeGreaterThanOrEqual(at);
  await pause.click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(true);
}
/** The device's own saved row for the recording, and whether it waits in the outbox. */
const localRow = (page: Page, recordingId: string) =>
  page.evaluate(
    (recordingId) =>
      new Promise<{ trackId: string; position: number; updatedAt: number; pending?: boolean } | undefined>((resolve, reject) => {
        const open = indexedDB.open("sonder");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction("progress").objectStore("progress").get(recordingId);
          get.onsuccess = () => { resolve(get.result); open.result.close(); };
          get.onerror = () => reject(get.error);
        };
      }),
    recordingId,
  );

test("back in view, paused device A shows B's later place before play, and play goes on from there", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  await listenAndPause(page, release, 100);
  await expect.poll(async () => (await serverPlace(page, release))?.position ?? -1).toBeCloseTo(100, 0);
  const own = (await serverPlace(page, release))!;

  // Device B opens the book at A's place, listens on to 300 s and pauses.
  const b = await deviceB(browser);
  await listenAndPause(b, release, 300);
  await expect.poll(async () => (await serverPlace(page, release))?.position ?? -1).toBeGreaterThanOrEqual(300);
  const later = (await serverPlace(page, release))!;
  expect(later.updatedAt).toBeGreaterThan(own.updatedAt);
  // A has not moved by itself.
  expect((await audioState(page)).position).toBeCloseTo(100, 0);

  await comeIntoView(page);
  // Before play is pressed: the element, the dock's time and the jump to undo.
  await expect.poll(async () => (await audioState(page)).position).toBeCloseTo(later.position, 0);
  expect((await audioState(page)).paused).toBe(true);
  await expect(dock(page).locator(".dock-progress > span").first()).toHaveText("5:00");
  await expect(dock(page).getByRole("button", { name: "Play", exact: true })).toBeVisible();
  mkdirSync(OUT, { recursive: true });
  await openListen(page);
  await page.getByRole("button", { name: "Earlier positions", exact: true }).click();
  const history = page.getByRole("dialog", { name: "Position history", exact: true });
  await expect(history.getByRole("button", { name: /^Other device · 1:40/ })).toBeVisible();
  const settled = () => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
  await settled();
  await page.screenshot({ path: `${OUT}/paused-catch-up-history-phone.png` });
  await page.setViewportSize({ width: 1280, height: 800 });
  await settled();
  await page.screenshot({ path: `${OUT}/paused-catch-up-history-desktop.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press("Escape");
  await expect(history).toBeHidden();
  await page.goBack();

  // The pick-up wrote nothing: the server still has B's save.
  expect(await serverPlace(page, release)).toEqual(expect.objectContaining({ position: later.position, updatedAt: later.updatedAt }));
  // Play continues from B's place, and the server's place is not set back.
  await dock(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  const plays = await page.evaluate(() => (window as any).__plays as { position: number }[]);
  expect(plays.at(-1)!.position).toBeCloseTo(later.position, 0);
  await dock(page).getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await serverPlace(page, release))!.updatedAt).toBeGreaterThan(later.updatedAt);
  expect((await serverPlace(page, release))!.position).toBeGreaterThanOrEqual(later.position);
});

/** The place device A paused at: 100 s, and at most 2 s that it played on before the pause took effect. */
const atStored = (position: number) => position >= 100 && position <= 102;
/** Device A listened to 100 s and was closed; device B then saved 400 s. Resolves to B's save. */
async function closedThenLaterElsewhere(page: Page, browser: Browser, release: Release, track = 0) {
  await listenAndPause(page, release, 100);
  await expect.poll(async () => atStored((await serverPlace(page, release))?.position ?? -1)).toBe(true);
  // Closed only once its own save is in and marked so: A has nothing left to send.
  await expect.poll(async () => (await localRow(page, release.recordingId))?.pending).toBe(false);
  await page.goto("about:blank");
  const own = (await serverPlace(page, release))!;
  const b = await deviceB(browser);
  await b.goto("/");
  const saved = await b.request.post("/api/progress", {
    data: { recordingId: release.recordingId, trackId: release.tracks[track], position: 400, duration: 640, updatedAt: Math.max(Date.now(), own.updatedAt + 1) },
  });
  expect((await saved.json()).conflict).toBe(false);
  return (await serverPlace(page, release))!;
}

test("a book opened from the stored library, before the server's books arrive, opens at the place another device saved later", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  const later = await closedThenLaterElsewhere(page, browser, release);
  // The books of the server do not arrive: the mini player holds the book as this device stored it, at 100 s (#1080).
  let letBooks!: () => void;
  const held = new Promise<void>((resolve) => { letBooks = resolve; });
  await page.route("**/api/books", async (route) => { await held; await route.continue().catch(() => {}); });
  await page.goto("/");
  await openListen(page);
  await expect.poll(() => openedAt(page)).toBeCloseTo(400, 0);
  expect((await audioState(page)).paused).toBe(true);
  letBooks();
  // Opening never puts the older place back on the server.
  await expect.poll(async () => (await localRow(page, release.recordingId))?.position ?? -1).toBeCloseTo(400, 0);
  expect((await serverPlace(page, release))!.position).toBeCloseTo(later.position, 0);
  await listenFace(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  expect((await audioState(page)).position).toBeGreaterThanOrEqual(399);
});

test("a book opened while the server's place does not arrive keeps that place on the server, and play goes on from it", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  const later = await closedThenLaterElsewhere(page, browser, release);
  await page.route("**/api/books", () => {});
  // The first read of the place, as the book opens, is not answered.
  let reads = 0;
  await page.route(`**/api/progress/${encodeURIComponent(release.recordingId)}`, (route) => (++reads > 1 ? route.continue() : undefined));
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/progress") sent.push(request.postDataJSON());
  });
  await page.goto("/");
  await openListen(page);
  // The place stored here, since nothing newer is known.
  await expect.poll(async () => atStored(await openedAt(page))).toBe(true);
  // The player's own ticks save nothing while it stands at that place.
  await page.evaluate(() => ((window as any).__audioElements as HTMLAudioElement[]).find((a) => !!a.src)!.dispatchEvent(new Event("timeupdate")));
  await expect(listenFace(page).getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  expect(sent).toEqual([]);
  expect((await serverPlace(page, release))!).toEqual(expect.objectContaining({ position: later.position, updatedAt: later.updatedAt }));
  await listenFace(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  await expect.poll(async () => (await audioState(page)).position).toBeGreaterThanOrEqual(399);
  await listenFace(page).getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await serverPlace(page, release))!.updatedAt).toBeGreaterThan(later.updatedAt);
  expect((await serverPlace(page, release))!.position).toBeGreaterThanOrEqual(399);
});

for (const answer of ["after 2 s", "never"] as const)
  test(`a book played on from its stored place, the server's place arriving ${answer}: the player is not moved and its place is saved`, async ({ page, browser }) => {
    await instrument(page);
    const release = await importRelease(page);
    const later = await closedThenLaterElsewhere(page, browser, release);
    await page.route("**/api/books", () => {});
    // Slower than the 1.5 s that opening the book and pressing play wait.
    await page.route(`**/api/progress/${encodeURIComponent(release.recordingId)}`, async (route) => {
      if (answer === "never") return route.abort();
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.continue().catch(() => {});
    });
    await page.goto("/");
    await openListen(page);
    await expect.poll(async () => atStored(await openedAt(page))).toBe(true);
    await listenFace(page).getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(async () => (await serverPlace(page, release))!.updatedAt, { timeout: 15_000 }).toBeGreaterThan(later.updatedAt);
    expect((await serverPlace(page, release))!.position).toBeLessThan(150);
    expect((await audioState(page)).paused).toBe(false);
    expect((await audioState(page)).position).toBeLessThan(150);
    await listenFace(page).getByRole("button", { name: "Earlier positions", exact: true }).click();
    const history = page.getByRole("dialog", { name: "Position history", exact: true });
    await expect(history).toBeVisible();
    await expect(history.getByRole("button", { name: /^Other device · 6:40/ })).toHaveCount(answer === "never" ? 0 : 1);
  });

/** What sends the saves that wait on this device, besides the save itself. */
const senders = {
  "the connection is back": () => window.dispatchEvent(new Event("online")),
  "the app is back in view": () => document.dispatchEvent(new Event("visibilitychange")),
  "the library changed": () => window.dispatchEvent(new Event("sonder:library-changed")),
};
/**
 * Device A plays on from its stored place while the server's place, 400 s by now, is still read: resolves then, with
 * what A has sent and `answer`, which lets the read through to the server.
 */
async function playingWhileRead(page: Page, browser: Browser) {
  await instrument(page);
  const release = await importRelease(page);
  const later = await closedThenLaterElsewhere(page, browser, release);
  await page.route("**/api/books", () => {});
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  let reads = 0;
  // Opening the book and pressing play get no answer; the read before the first save gets one when the test says.
  await page.route(`**/api/progress/${encodeURIComponent(release.recordingId)}`, async (route) => {
    if (++reads < 3) return;
    if (reads === 3) await answered;
    await route.continue().catch(() => {});
  });
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/progress") sent.push(request.postDataJSON());
  });
  await page.goto("/");
  await openListen(page);
  await expect.poll(async () => atStored(await openedAt(page))).toBe(true);
  await listenFace(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => reads).toBe(3);
  await expect.poll(async () => (await localRow(page, release.recordingId))?.pending).toBe(true);
  return { release, later, sent, answer };
}
/** The save has gone to the server, and Position history has the other device's 400 s as its one entry from there. */
async function sentWithTheOtherPlaceKept(page: Page, release: Release, later: { updatedAt: number }) {
  await expect.poll(async () => (await serverPlace(page, release))!.updatedAt).toBeGreaterThan(later.updatedAt);
  expect((await serverPlace(page, release))!.position).toBeLessThan(150);
  await listenFace(page).getByRole("button", { name: "Earlier positions", exact: true }).click();
  const entries = page.getByRole("dialog", { name: "Position history", exact: true }).getByRole("button", { name: /^Other device · / });
  await expect(entries).toHaveCount(1);
  await expect(entries).toHaveText(/^Other device · 6:40/);
}
for (const [name, send] of Object.entries(senders))
  test(`${name} while the server's place is still read: the save waits, and the other device's place is kept`, async ({ page, browser }) => {
    const { release, later, sent, answer } = await playingWhileRead(page, browser);
    await page.evaluate(send);
    // Time enough for a save to go.
    await page.waitForTimeout(1000);
    expect(sent).toEqual([]);
    expect(await serverPlace(page, release)).toEqual(later);
    answer();
    await sentWithTheOtherPlaceKept(page, release, later);
  });

test("a second save and all that sends it, late in the read of the server's place: nothing goes early, and no place of this device is taken for another's", async ({ page, browser }) => {
  const { release, later, sent, answer } = await playingWhileRead(page, browser);
  const first = (await localRow(page, release.recordingId))!;
  await listenFace(page).getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await localRow(page, release.recordingId))!.updatedAt).toBeGreaterThan(first.updatedAt);
  for (const send of Object.values(senders)) await page.evaluate(send);
  await page.waitForTimeout(1000);
  expect(sent).toEqual([]);
  answer();
  await sentWithTheOtherPlaceKept(page, release, later);
});

test("a later place in a file the stored book does not have stays on the server while the book stands where it opened", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  const later = await closedThenLaterElsewhere(page, browser, release, 1);
  // The book as this device stored it, before its second file came.
  await page.route("**/blank", (route) => route.fulfill({ contentType: "text/html", body: "" }));
  await page.goto("/blank");
  await page.evaluate(({ id, second }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("sonder");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const change = open.result.transaction("books", "readwrite");
      const books = change.objectStore("books");
      const read = books.get(id);
      read.onsuccess = () => books.put({ ...read.result, tracks: read.result.tracks.filter((track: { id: string }) => track.id !== second) });
      change.oncomplete = () => { open.result.close(); resolve(); };
      change.onabort = () => reject(change.error);
    };
  }), { id: release.id, second: release.tracks[1] });
  await page.route("**/api/books", () => {});
  const sent: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/progress") sent.push(request.postDataJSON());
  });
  await page.goto("/");
  await openListen(page);
  await expect.poll(() => openedAt(page)).toBeGreaterThanOrEqual(100);
  await expect(listenFace(page).getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  await page.evaluate(() => ((window as any).__audioElements as HTMLAudioElement[]).find((a) => !!a.src)!.dispatchEvent(new Event("timeupdate")));
  expect((await localRow(page, release.recordingId))!.trackId).toBe(release.tracks[0]);
  expect(sent).toEqual([]);
  expect(await serverPlace(page, release)).toEqual(later);
});

test("signing out while a book waits for the server's place starts no sound", async ({ page }) => {
  await instrument(page);
  const release = await importRelease(page);
  let reads = 0;
  await page.route(`**/api/progress/${encodeURIComponent(release.recordingId)}`, () => { reads++; });
  await page.goto(`/#book/${encodeURIComponent(release.workId)}`);
  await page.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
  await expect.poll(() => reads).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event("sonder:unauthorized")));
  await expect(page.locator(".app-shell")).toHaveCount(0);
  // Past the 1.5 s the book waits.
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => (window as any).__plays)).toEqual([]);
});

test("Media Session play on paused device A starts from B's later place on another track without the app in view", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  await listenAndPause(page, release, 100);
  await expect.poll(async () => (await serverPlace(page, release))?.position ?? -1).toBeCloseTo(100, 0);
  // Device B saves a later place on the second file.
  const b = await deviceB(browser);
  await b.goto("/");
  const saved = await b.request.post("/api/progress", {
    data: { recordingId: release.recordingId, trackId: release.tracks[1], position: 50, duration: 640, updatedAt: Date.now() },
  });
  expect((await saved.json()).conflict).toBe(false);
  const later = (await serverPlace(page, release))!;
  // Every save A sends from here on.
  const sent: { trackId: string; position: number }[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/progress") sent.push(request.postDataJSON());
  });

  await remotePlay(page);
  await expect.poll(async () => (await audioState(page)).src).toContain(`/api/media/${encodeURIComponent(release.tracks[1])}`);
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  // `paused` is false from the call to play(), before the file has loaded: until then the element is at 0, silent, and
  // the player seeks it to B's place when the file's length is known (#838). What must hold is where the sound begins.
  const heardOnB = () =>
    page.evaluate((path) => ((window as any).__heard as { src: string; position: number }[]).filter((h) => h.src.includes(path)), `/api/media/${encodeURIComponent(release.tracks[1])}`);
  await expect.poll(async () => (await heardOnB()).length).toBeGreaterThan(0);
  const first = (await heardOnB())[0];
  expect(first.position).toBeGreaterThanOrEqual(49);
  expect(first.position).toBeLessThan(60);
  expect((await audioState(page)).position).toBeGreaterThanOrEqual(49);
  expect((await audioState(page)).position).toBeLessThan(60);
  // The place left on the first file is the jump to undo.
  const history = await page.evaluate(
    (recordingId) =>
      new Promise<any>((resolve) => {
        const open = indexedDB.open("sonder");
        open.onsuccess = () => {
          const get = open.result.transaction("positionHistory").objectStore("positionHistory").get(recordingId);
          get.onsuccess = () => resolve(get.result);
        };
      }),
    release.recordingId,
  );
  expect(history.entries.at(-1)).toEqual(expect.objectContaining({ kind: "device", trackId: release.tracks[0] }));
  expect(history.entries.at(-1).position).toBeCloseTo(100, 0);
  // Never the first file's old place, stamped newer: the server keeps B's file and goes on from B's place.
  const after = (await serverPlace(page, release))!;
  expect(after.trackId).toBe(release.tracks[1]);
  expect(after.position).toBeGreaterThanOrEqual(later.position - 1);
  await dock(page).getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await serverPlace(page, release))!.updatedAt).toBeGreaterThan(later.updatedAt);
  expect((await serverPlace(page, release))!.trackId).toBe(release.tracks[1]);
  expect((await serverPlace(page, release))!.position).toBeGreaterThanOrEqual(later.position);
  // A never sent the first file's old place after B's save.
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.filter((p) => p.trackId !== release.tracks[1])).toEqual([]);
});

test("Media Session play on paused device A on the same track lands on B's place", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  await listenAndPause(page, release, 100);
  await expect.poll(async () => (await serverPlace(page, release))?.position ?? -1).toBeCloseTo(100, 0);
  const b = await deviceB(browser);
  await b.goto("/");
  expect((await (await b.request.post("/api/progress", {
    data: { recordingId: release.recordingId, trackId: release.tracks[0], position: 400, duration: 640, updatedAt: Date.now() },
  })).json()).conflict).toBe(false);
  await remotePlay(page);
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  const plays = await page.evaluate(() => (window as any).__plays as { position: number }[]);
  expect(plays.at(-1)!.position).toBeCloseTo(400, 0);
  await dock(page).getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await serverPlace(page, release))!.position).toBeGreaterThanOrEqual(400);
});

test("every resume from a pause (the dock's Play, Space, Media Session play and Listen's Play) checks before it plays", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  await listenAndPause(page, release, 100);
  await expect.poll(async () => (await serverPlace(page, release))?.position ?? -1).toBeCloseTo(100, 0);
  const b = await deviceB(browser);
  await b.goto("/");
  let fromB = 0;
  const saveOnB = async (position: number) => {
    const answer = await (await b.request.post("/api/progress", {
      data: { recordingId: release.recordingId, trackId: release.tracks[0], position, duration: 640, updatedAt: Date.now() },
    })).json();
    expect(answer.conflict).toBe(false);
    fromB = answer.progress.updatedAt;
  };
  // A's pause is saved a moment after the press, so it can land after a save B makes at once: then A's place is
  // the newest and rightly stays. Device B saves its next place only once the server has A's pause.
  const pauseOnA = async (button: ReturnType<Page["locator"]>) => {
    await button.click();
    await expect.poll(async () => (await audioState(page)).paused).toBe(true);
    await expect.poll(async () => {
      const own = await localRow(page, release.recordingId);
      const server = await serverPlace(page, release);
      return !!own && !own.pending && own.updatedAt > fromB && server?.updatedAt === own.updatedAt;
    }).toBe(true);
  };
  const resumes: [string, () => Promise<unknown>, number][] = [
    ["the dock's Play", () => dock(page).getByRole("button", { name: "Play", exact: true }).click(), 200],
    ["Space", async () => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press(" ");
    }, 300],
    ["Media Session play", () => remotePlay(page), 400],
    ["Listen's Play", async () => {
      await openListen(page);
      await listenFace(page).getByRole("button", { name: "Play", exact: true }).click();
    }, 500],
  ];
  for (const [name, resume, position] of resumes) {
    await saveOnB(position);
    const plays = (await page.evaluate(() => (window as any).__plays.length)) as number;
    const pressed = (await page.evaluate(() => performance.now())) as number;
    await resume();
    await expect.poll(async () => (await audioState(page)).paused, name).toBe(false);
    const played = (await page.evaluate((from) => (window as any).__plays.slice(from), plays)) as { at: number; position: number }[];
    expect(played.length, name).toBe(1);
    expect(played[0].position, name).toBeCloseTo(position, 0);
    // The read of the server's place went out after the press and before play() (#773c: one resume path for all).
    const reads = (await page.evaluate(() => (window as any).__progressReads)) as number[];
    expect(reads.filter((at) => at >= pressed && at <= played[0].at).length, name).toBeGreaterThan(0);
    await pauseOnA(name === "Listen's Play"
      ? listenFace(page).getByRole("button", { name: "Pause", exact: true })
      : dock(page).getByRole("button", { name: "Pause", exact: true }));
    expect((await serverPlace(page, release))!.position, name).toBeGreaterThanOrEqual(position);
  }
  mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: `${OUT}/paused-catch-up-resume-listen-phone.png` });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: `${OUT}/paused-catch-up-resume-listen-desktop.png` });
});

test("a playing player is never moved", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  await page.goto("/");
  await playFromLibrary(page, release.title);
  await expect(dock(page).getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await setPosition(page, 100);
  const b = await deviceB(browser);
  await b.goto("/");
  expect((await (await b.request.post("/api/progress", {
    data: { recordingId: release.recordingId, trackId: release.tracks[0], position: 500, duration: 640, updatedAt: Date.now() + 60_000 },
  })).json()).conflict).toBe(false);
  const reads: string[] = [];
  page.on("request", (request) => { if (request.url().includes(`/api/progress/${encodeURIComponent(release.recordingId)}`)) reads.push(request.url()); });
  await comeIntoView(page);
  await page.waitForTimeout(1000);
  const playing = await audioState(page);
  expect(playing.paused).toBe(false);
  expect(playing.position).toBeLessThan(110);
  // A playing player does not even ask.
  expect(reads).toEqual([]);
});

test("a paused player whose own save is newer than the server's stays where it is", async ({ page, browser }) => {
  await instrument(page);
  const release = await importRelease(page);
  // A's saves wait in its outbox, so the server's place can be an older one from B.
  await page.route("**/api/progress", (route) => (route.request().method() === "POST" ? route.abort() : route.continue()));
  await listenAndPause(page, release, 120);
  await expect.poll(async () => (await localRow(page, release.recordingId))?.pending).toBe(true);
  const own = (await localRow(page, release.recordingId))!;
  expect(own.position).toBeCloseTo(120, 0);
  const b = await deviceB(browser);
  await b.goto("/");
  expect((await (await b.request.post("/api/progress", {
    data: { recordingId: release.recordingId, trackId: release.tracks[0], position: 500, duration: 640, updatedAt: own.updatedAt - 5_000 },
  })).json()).conflict).toBe(false);
  await comeIntoView(page);
  await page.waitForTimeout(1000);
  expect((await audioState(page)).position).toBeCloseTo(120, 0);
  // Pressing play too resumes from its own place; its queued save is still its own.
  await dock(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  const plays = await page.evaluate(() => (window as any).__plays as { position: number }[]);
  expect(plays.at(-1)!.position).toBeCloseTo(120, 0);
  expect((await localRow(page, release.recordingId))?.pending).toBe(true);
  expect((await localRow(page, release.recordingId))!.position).toBeLessThan(200);
});

test("with a slow server, or offline, play resumes from the local place within about 1.5 s and the outbox is unchanged", async ({ page, browser, context }) => {
  await instrument(page);
  const release = await importRelease(page);
  // A's saves wait in its outbox (the server does not take them), so the outbox can be compared after the resume.
  await page.route("**/api/progress", (route) => (route.request().method() === "POST" ? route.abort() : route.continue()));
  await listenAndPause(page, release, 100);
  await expect.poll(async () => (await localRow(page, release.recordingId))?.pending).toBe(true);
  const queued = (await localRow(page, release.recordingId))!;
  const b = await deviceB(browser);
  await b.goto("/");
  expect((await (await b.request.post("/api/progress", {
    data: { recordingId: release.recordingId, trackId: release.tracks[0], position: 400, duration: 640, updatedAt: Date.now() + 60_000 },
  })).json()).conflict).toBe(false);

  // The server's answer to the read takes 5 s.
  const reads: string[] = [];
  await page.route(`**/api/progress/${encodeURIComponent(release.recordingId)}`, async (route) => {
    reads.push(route.request().url());
    await new Promise((resolve) => setTimeout(resolve, 5000));
    await route.continue().catch(() => {});
  });
  // The press as the page gets it: the time Playwright takes to reach the button (over a second in Firefox on a busy
  // host) is not the resume's wait (#986).
  await page.evaluate(() => addEventListener("click", () => ((window as any).__pressed = performance.now()), { capture: true, once: true }));
  await dock(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__plays.length)).toBeGreaterThan(0);
  await expect.poll(async () => (await audioState(page)).paused).toBe(false);
  const play = await page.evaluate(() => ((window as any).__plays as { at: number; position: number }[]).at(-1)!);
  expect(reads.length).toBe(1);
  // About 1.5 s, and on a busy host longer; what it must not do is wait for the answer, which takes 5 s.
  expect(play.at - (await page.evaluate(() => (window as any).__pressed as number))).toBeLessThan(4000);
  expect(atStored(play.position), `played from ${play.position}`).toBe(true);
  // The queued save is the device's own, not replaced by the server's place.
  const outbox = (await localRow(page, release.recordingId))!;
  expect(outbox.pending).toBe(true);
  expect(outbox.position).toBeLessThan(200);
  expect(outbox.updatedAt).toBeGreaterThanOrEqual(queued.updatedAt);
  await dock(page).getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await audioState(page)).paused).toBe(true);
  // Let the slow answer arrive: the late answer moves nothing, since a newer request replaced its check.
  await page.waitForTimeout(5000);
  expect((await audioState(page)).position).toBeLessThan(200);

  // Offline: no read at all, play at once from the local place.
  const before = reads.length;
  const place = (await audioState(page)).position;
  await context.setOffline(true);
  const offlineAt = await page.evaluate(() => performance.now());
  await dock(page).getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => page.evaluate((after) => ((window as any).__plays as { at: number }[]).filter((p) => p.at > after).length, offlineAt)).toBeGreaterThan(0);
  const offlinePlay = await page.evaluate((after) => ((window as any).__plays as { at: number; position: number }[]).find((p) => p.at > after)!, offlineAt);
  expect(offlinePlay.at - offlineAt).toBeLessThan(1500);
  expect(offlinePlay.position).toBeCloseTo(place, 0);
  expect(reads.length).toBe(before);
  expect((await localRow(page, release.recordingId))?.pending).toBe(true);
  await context.setOffline(false);
});
