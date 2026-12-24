// @projects firefox, webkit
// A kept book whose stored files the browser lost or cut short (#1082). The files are damaged on disk while the browser
// is closed, so the app meets what each browser really answers: the record and the sizes look complete.
import { test, expect, type BrowserContext, type LaunchOptions, type Locator, type Page, type PlaywrightWorkerArgs } from "@playwright/test";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

const DAY = 24 * 60 * 60 * 1000;
const filesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesIn(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));

/** The track's stored copy: its row, its failed checks, and what each chunk stored for it gives when its last byte is read. */
const stored = (page: Page, trackId: string) =>
  page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("sonder");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const read = (store: string, make: (s: IDBObjectStore) => IDBRequest) =>
      new Promise<any>((resolve, reject) => {
        const request = make(db.transaction(store).objectStore(store));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    try {
      const row = await read("downloads", (s) => s.get(id));
      const note = await read("preferences", (s) => s.get(`unreadable-copy:${id}`));
      const keys = ((await read("downloadChunks", (s) => s.getAllKeys())) as [string, number][]).filter(([key]) => key.startsWith(id));
      const last: number[] = [];
      for (const key of keys) {
        const blob = (await read("downloadChunks", (s) => s.get(key)).catch(() => null))?.blob as Blob | undefined;
        last.push(blob ? await blob.slice(blob.size - 1).stream().getReader().read().then((read) => read.value?.byteLength ?? 0, () => 0) : 0);
      }
      return { generation: row?.generation as string | undefined, starts: (note?.value?.starts ?? 0) as number, chunkKeys: [...new Set(keys.map(([key]) => key))], last };
    } finally {
      db.close();
    }
  }, trackId);

/** The failed check of today, as failures at two starts of a day ago. */
const twiceADayAgo = (page: Page, trackId: string) =>
  page.evaluate(([id, day]) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("sonder");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("preferences", "readwrite");
      const notes = tx.objectStore("preferences");
      const get = notes.get(`unreadable-copy:${id}`);
      get.onsuccess = () => {
        const { key, value } = get.result;
        notes.put({ key, value: { ...value, starts: 2, firstAt: value.firstAt - (day as number), lastAt: value.lastAt - (day as number) } });
      };
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  }), [trackId, DAY] as const);

/** The media element the player plays is not in the document: the last one asked to play. */
const watchAudio = (context: BrowserContext) =>
  context.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      (window as any).__audio = this;
      return play.call(this);
    };
  });
const played = (page: Page) => page.evaluate(() => ((window as any).__audio as HTMLMediaElement | undefined)?.currentTime ?? 0);

type Kept = { page: Page; context: BrowserContext; trackId: string; generation: string | undefined; line: () => Locator; listen: () => Promise<void> };
type Browser = { playwright: PlaywrightWorkerArgs["playwright"]; browserName: "chromium" | "firefox" | "webkit"; launchOptions: LaunchOptions; baseURL: string | undefined };

const start = async ({ playwright, browserName, launchOptions, baseURL }: Browser, profile: string) => {
  const context = await playwright[browserName].launchPersistentContext(profile, { ...launchOptions, baseURL, viewport: { width: 390, height: 844 } });
  await watchAudio(context);
  return { context, page: context.pages()[0] ?? (await context.newPage()) };
};
const bookRegion = (page: Page) => page.getByRole("region", { name: "Book", exact: true });
const keepLine = (page: Page) => bookRegion(page).locator("#book-keep-line");

/** One book kept on this device in a browser profile that is then closed; each test damages a copy of that profile. */
let kept: { profile: string; workId: string; recordingId: string; trackId: string; generation: string | undefined };
test.beforeAll(async ({ playwright, browserName, launchOptions, baseURL }) => {
  const profile = mkdtempSync(path.join(tmpdir(), "sonder-kept-"));
  const { context, page } = await start({ playwright, browserName, launchOptions, baseURL }, profile);
  try {
    const made = await page.request.post("/api/import", {
      multipart: { title: `Unreadable ${randomUUID().slice(0, 8)}`, author: "Keep QA", file: { name: "Chapter.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
    });
    expect(made.ok()).toBe(true);
    const { id } = await made.json();
    const book = (await (await page.request.get("/api/books")).json()).find((b: { id: string }) => b.id === id);
    kept = { profile, workId: book.workId, recordingId: book.recordingId, trackId: book.tracks[0].id, generation: undefined };
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await page.goto(`/#book/${encodeURIComponent(book.workId)}`);
    await bookRegion(page).getByRole("switch", { name: "Keep on this device", exact: true }).click();
    await expect(keepLine(page)).toHaveText(/5\.1 MB$/, { timeout: 15_000 });
    const first = await stored(page, kept.trackId);
    expect([first.starts, first.last]).toEqual([0, [1, 1]]);
    kept.generation = first.generation;
  } finally {
    await context.close();
  }
});
test.afterAll(async ({ playwright, baseURL }) => {
  if (!kept) return;
  rmSync(kept.profile, { recursive: true, force: true });
  const request = await playwright.request.newContext({ baseURL });
  expect((await request.delete(`/api/works/${encodeURIComponent(kept.workId)}/library`)).ok()).toBe(true);
  await request.dispose();
});

/** The kept book with its files damaged while the browser is closed; `look` gets the next start. */
async function afterDamage(browser: Browser, damage: "lost" | "cut short", look: (kept: Kept) => Promise<void>) {
  const profile = mkdtempSync(path.join(tmpdir(), "sonder-unreadable-"));
  cpSync(kept.profile, profile, { recursive: true, verbatimSymlinks: true });
  const files = filesIn(profile).filter((file) => /\.files\/|\.blob|indexeddb\.blob/.test(file) && statSync(file).size > 500_000);
  expect(files.length, "the browser's files of the two sections").toBe(2);
  for (const file of files) damage === "lost" ? rmSync(file) : truncateSync(file, 1000);
  const { context, page } = await start(browser, profile);
  try {
    // Every test listens from the start of the book, whatever the one before it played.
    const reset = await page.request.post("/api/progress", { data: { recordingId: kept.recordingId, trackId: kept.trackId, position: 0, duration: 640, updatedAt: Date.now() } });
    expect(reset.ok()).toBe(true);
    await page.goto(`/#book/${encodeURIComponent(kept.workId)}`);
    await expect.poll(async () => (await stored(page, kept.trackId)).starts, { timeout: 15_000 }).toBe(1);
    await look({ page, context, trackId: kept.trackId, generation: kept.generation, line: () => keepLine(page), listen: () => bookRegion(page).getByRole("button", { name: "Listen", exact: true }).click() });
  } finally {
    await context.setOffline(false).catch(() => {});
    await context.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true });
  }
}

for (const damage of ["lost", "cut short"] as const) {
  test(`a kept book whose files are ${damage} stays kept at first, and plays from the server`, async ({ playwright, browserName, launchOptions, baseURL }) => {
    await afterDamage({ playwright, browserName, launchOptions, baseURL }, damage, async ({ page, trackId, generation, line, listen }) => {
      await expect(line()).toHaveText(/5\.1 MB$/);
      await listen();
      await expect.poll(() => played(page), { timeout: 15_000 }).toBeGreaterThan(1);
      expect((await stored(page, trackId)).generation).toBe(generation);
      // A second start the same day counts, and still changes nothing.
      await page.reload();
      await expect.poll(async () => (await stored(page, trackId)).starts, { timeout: 15_000 }).toBe(2);
      expect((await stored(page, trackId)).generation).toBe(generation);
    });
  });

  test(`a kept book whose files stay ${damage} is saved again, and then plays without a connection`, async ({ playwright, browserName, launchOptions, baseURL }) => {
    await afterDamage({ playwright, browserName, launchOptions, baseURL }, damage, async ({ page, context, trackId, generation, line, listen }) => {
      // The third start, a day after the first failure: Keep saves the book again by itself.
      await twiceADayAgo(page, trackId);
      await page.reload();
      await expect.poll(async () => (await stored(page, trackId)).generation, { timeout: 15_000 }).not.toBe(generation);
      const again = await stored(page, trackId);
      expect(again.last, "only the new sections are left, and they read").toEqual([1, 1]);
      expect(again.chunkKeys).toHaveLength(1);
      await expect(line()).toHaveText(/5\.1 MB$/);
      await page.reload();
      await expect(line()).toHaveText(/5\.1 MB$/);
      await context.setOffline(true);
      await listen();
      await expect.poll(() => played(page), { timeout: 15_000 }).toBeGreaterThan(1);
    });
  });
}
