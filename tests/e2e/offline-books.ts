// The books of the offline specs (offline-restart, offline-stalls): made and kept on the device in a profile that
// outlives its browser, and played again after a relaunch.
import { expect, type BrowserContext, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { launchInstalledProfile, unreachableProxyArgs } from "./installed-profile";

// The books made leave the library after their test. A stall test's page saves its place by a clock put forward, which
// would keep its book the one to continue in the next test.
export const made: string[] = [];
/** Takes the made books out of the library after each test. */
export function installOfflineBooks(test: { afterEach: (run: (fixtures: { request: APIRequestContext }) => Promise<void>) => void }) {
  test.afterEach(async ({ request }) => {
    for (const id of made.splice(0)) await request.delete(`/api/library/${id}`);
  });
}
// Each test makes a book and plays it by its title. The title is new each time: the
// spec's second project on the same server, or a repeat, would otherwise find two books of one title.
export const fresh = (title: string) => `${title} ${randomUUID().slice(0, 8)}`;

export function wave() {
  const n = 8000 * 10,
    b = Buffer.alloc(44 + n * 2);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++)
    b.writeInt16LE(Math.round(Math.sin((i * 440 * Math.PI * 2) / 8000) * 1000), 44 + i * 2);
  return b;
}
// A phone restart ends the browser process: nothing survives but the profile
// (IndexedDB, caches, the registered service worker).
export const launch = launchInstalledProfile;
export async function saveOnDevice(
  context: BrowserContext,
  title: string,
  choice?: "server",
  chapters = 1,
) {
  const page = context.pages()[0] || (await context.newPage());
  await page.goto("/");
  if (process.env.PLAYWRIGHT_AUTH === "1") {
    await page.getByLabel("Password", { exact: true }).fill(process.env.APP_PASSWORD!);
    await page.getByRole("button", { name: "Sign in" }).click();
  }
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  // The navigation's Add an audiobook and its import dialog went with the drawer (#581): the book comes in through the
  // import route, and the Library reads it again.
  const imported = await page.request.post("/api/import", {
    multipart: Object.fromEntries([
      ["title", title],
      ["author", "Sonder test"],
      ...Array.from({ length: chapters }, (_, i) => [
        `file${i}`,
        { name: chapters > 1 ? `${title} ${i + 1}.wav` : `${title}.wav`, mimeType: "audio/wav", buffer: wave() },
      ]),
    ]),
  });
  expect(imported.ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("sonder:library-changed")));
  await page.getByRole("button", { name: `About ${title}`, exact: true }).click();
  // The Book page's Keep on this device switch saves the book: the saver saves the chosen recording (#550).
  await page.getByRole("switch", { name: "Keep on this device", exact: true }).click();
  await expect(page.locator("#book-keep-line")).toHaveText(/^Audiobook · /, { timeout: 20000 });
  await page.getByRole("button", { name: "Back to Library", exact: true }).click();
  await expect(page).toHaveURL(/#library$/);
  const books = await (await page.request.get("/api/books")).json();
  const book = books.find((b: { title: string }) => b.title === title);
  made.push(book.id);
  // A place just past the start makes it the book to continue (#577): the Library's Continue card plays it later, as
  // the old card's Play did. The device stores the library with that place before the browser closes.
  expect((await page.request.post("/api/progress", { data: { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 1, duration: book.tracks[0].duration, updatedAt: Date.now() } })).ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("sonder:library-changed")));
  await expect(page.getByRole("region", { name: "Continue", exact: true }).getByRole("button", { name: `Continue ${title}`, exact: true })).toBeVisible();
  if (choice)
    await page.evaluate(
      ([recordingId, value]) =>
        new Promise<void>((resolve, reject) => {
          const req = indexedDB.open("sonder");
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const tx = req.result.transaction("preferences", "readwrite");
            tx.objectStore("preferences").put({ key: `playback-source:${recordingId}`, value });
            tx.oncomplete = () => {
              req.result.close();
              resolve();
            };
          };
        }),
      [book.recordingId, choice],
    );
  return book;
}
// "offline": the browser knows it has no network (airplane mode).
// "unreachable": it reports being online but nothing answers (no signal, server down).
export async function relaunchOffline(profile: string, mode: "offline" | "unreachable") {
  const context = await launch(
    profile,
    mode === "unreachable" ? unreachableProxyArgs : [],
  );
  if (mode === "offline") await context.setOffline(true);
  const page = context.pages()[0] || (await context.newPage());
  await page.goto("/");
  return { context, page };
}
export const storedChoice = (page: import("@playwright/test").Page, recordingId: string) =>
  page.evaluate(
    (id) =>
      new Promise<string | undefined>((resolve, reject) => {
        const req = indexedDB.open("sonder");
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const get = req.result
            .transaction("preferences")
            .objectStore("preferences")
            .get(`playback-source:${id}`);
          get.onsuccess = () => {
            req.result.close();
            resolve(get.result?.value);
          };
        };
      }),
    recordingId,
  );
/**
 * Plays the kept book from the Library (#577): it is under On device (when its copy is complete), and on All the
 * Continue card shows it (saveOnDevice gave it a place) with Play, which plays it without leaving the Library.
 */
export async function playKept(page: import("@playwright/test").Page, title: string, complete = true) {
  const chips = page.getByRole("group", { name: "Filter your library", exact: true });
  if (complete) {
    await chips.getByRole("button", { name: "On device", exact: true }).click();
    await expect(page.getByRole("button", { name: `About ${title}`, exact: true })).toBeVisible();
  }
  await chips.getByRole("button", { name: "All", exact: true }).click();
  const card = page.getByRole("region", { name: "Continue", exact: true });
  await expect(card.getByRole("button", { name: `Continue ${title}`, exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Play", exact: true }).click();
}
export async function playFromDock(page: import("@playwright/test").Page, title: string) {
  await playKept(page, title);
  await expect(
    page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".player-dock .playback-source")).toHaveText("Device cache");
  await page.waitForTimeout(1500);
  await expect(page.locator(".player-error")).toHaveCount(0);
  await expect(page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true })).toBeVisible();
}
