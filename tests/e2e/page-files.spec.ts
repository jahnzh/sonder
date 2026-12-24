// @projects firefox, webkit-iphone-now-playing
// The pages that are files of their own (src/own-file.ts, src/components/PageFile.tsx, #908): a file that cannot be
// loaded leaves the app standing. The page says so and offers Try again, which asks again in every browser, or Reload
// when the file is gone after an update of the server; the player, the tab bar and playback go on.
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { playFromLibrary } from "./library-play";

// The files are routed: WebKit's requests pass page.route only without a service worker (#523), which would also
// answer them from its cache.
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });

const SETTINGS = /\/assets\/settings-page-[^/]+\.js/;
const SERVER = /\/assets\/activity-server-[^/]+\.js/;
const nav = (page: Page) => page.getByRole("navigation", { name: "Main", exact: true });
const place = (page: Page, name: string) => nav(page).getByRole("button", { name, exact: true });
const notLoaded = (page: Page) => page.getByRole("alert").filter({ hasText: "This page could not be loaded" });
const tryAgain = (page: Page) => notLoaded(page).getByRole("button", { name: "Try again", exact: true });

const works: string[] = [];
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const workId of works.splice(0))
    expect((await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

/** A book that plays, with its element at hand. */
async function playing(page: Page) {
  const title = `Page files ${randomUUID().slice(0, 8)}`;
  const response = await page.request.post("/api/import", {
    multipart: { title, author: "Page files QA", file: { name: "Narration.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  const book = (await (await page.request.get("/api/books")).json()).find((b: any) => b.id === id);
  works.push(book.workId);
  await page.addInitScript(() => {
    const elements: HTMLAudioElement[] = [];
    (window as any).__audio = elements;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) { super(src); elements.push(this); }
    };
  });
  await page.goto("/");
  await playFromLibrary(page, title);
  await expect.poll(async () => (await element(page)).position).toBeGreaterThan(0.5);
  return { title, recordingId: book.recordingId as string };
}
const element = (page: Page) =>
  page.evaluate(() => {
    const audio = ((window as any).__audio as HTMLAudioElement[]).find((a) => !!a.src);
    return { position: audio?.currentTime ?? -1, paused: audio?.paused ?? true };
  });
/** The app stands: the four places and the mini player, and the book plays on. */
async function playsOn(page: Page, title: string) {
  await expect(nav(page).getByRole("button")).toHaveCount(4);
  await expect(page.locator(".player-dock .dock-book")).toContainText(title);
  const before = await element(page);
  expect(before.paused).toBe(false);
  await expect.poll(async () => (await element(page)).position).toBeGreaterThan(before.position + 0.5);
}

test("Settings without a connection: the page says so, the book plays on, and Try again brings the page", async ({ page }) => {
  const { title } = await playing(page);
  let asked = 0;
  await page.route(SETTINGS, (route) => { asked++; return route.abort("internetdisconnected"); });
  await place(page, "Settings").click();
  await expect(notLoaded(page)).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await playsOn(page, title);
  // Still no connection: it asks again, and says the same.
  const before = asked;
  await tryAgain(page).click();
  await expect.poll(() => asked).toBeGreaterThan(before);
  await expect(tryAgain(page)).toBeEnabled();
  await page.screenshot({ path: `artifacts/page-file-not-loaded-390-${test.info().project.name}.png` });
  // The other places work, and coming back asks again too.
  await place(page, "Library").click();
  await expect(page.getByRole("heading", { level: 1, name: "Library", exact: true })).toBeVisible();
  await place(page, "Settings").click();
  await expect(tryAgain(page)).toBeEnabled();
  await page.unroute(SETTINGS);
  await tryAgain(page).click();
  await expect(page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("button", { name: /^Playback\b/ })).toBeVisible();
  await expect(notLoaded(page)).toHaveCount(0);
  await playsOn(page, title);
});

test("Settings after an update of the server: the page offers a reload, which pauses and brings it", async ({ page }) => {
  const { title, recordingId } = await playing(page);
  // The server's own answer for a file of an earlier build, and a newer build on it.
  await page.route(SETTINGS, (route) => route.continue({ url: new URL("/assets/settings-page-earlier.js", route.request().url()).href }));
  await page.route("**/build.json", (route) => route.fulfill({ json: { id: "a-newer-build" } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const notice = page.getByRole("status").filter({ hasText: "An app update is ready" });
  await expect(notice).toBeVisible();
  await place(page, "Settings").click();
  await expect(notLoaded(page)).toContainText("The app has been updated since you opened it.");
  await expect(tryAgain(page)).toHaveCount(0);
  // One Reload on screen, and nothing reloads by itself.
  await expect(notice).toHaveCount(0);
  await playsOn(page, title);
  await page.screenshot({ path: `artifacts/page-file-gone-390-${test.info().project.name}.png` });
  const { position } = await element(page);
  await page.unroute(SETTINGS);
  await page.unroute("**/build.json");
  await Promise.all([page.waitForEvent("load"), notLoaded(page).getByRole("button", { name: "Reload", exact: true }).click()]);
  await expect(page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("button", { name: /^Playback\b/ })).toBeVisible();
  // The place was saved before the reload.
  const saved = async () => (await (await page.request.get(`/api/progress/${encodeURIComponent(recordingId)}`)).json()).progress?.position ?? 0;
  await expect.poll(saved).toBeGreaterThanOrEqual(position);
});

test("Activity's Server part: Try again without a connection, Reload when the file is gone (404)", async ({ page }) => {
  await page.route(SERVER, (route) => route.abort("internetdisconnected"));
  await page.goto("/#activity/server");
  await expect(tryAgain(page)).toBeEnabled();
  // Activity's own header and parts stay.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Activity");
  await page.unroute(SERVER);
  await page.route(SERVER, (route) => route.fulfill({ status: 404, body: "" }));
  await tryAgain(page).click();
  await expect(notLoaded(page).getByRole("button", { name: "Reload", exact: true })).toBeVisible();
  // Another part and back asks again.
  await page.unroute(SERVER);
  const part = (name: string) => page.getByRole("radiogroup", { name: "Activity", exact: true }).getByRole("radio", { name, exact: true });
  await part("This device").click();
  await expect(notLoaded(page)).toHaveCount(0);
  await part("Server").click();
  await expect(page.getByRole("list", { name: "Other", exact: true })).toBeVisible();
});

test("Settings on a slow line: the file that comes after its time shows the page without Try again", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await expect(nav(page).getByRole("button")).toHaveCount(4);
  let asked = 0;
  let deliver!: () => void;
  const line = new Promise<void>((resolve) => { deliver = resolve; });
  await page.route(SETTINGS, async (route) => { asked++; await line; await route.continue(); });
  await place(page, "Settings").click();
  await expect.poll(() => asked).toBe(1);
  await page.clock.fastForward(16_000);
  await expect(tryAgain(page)).toBeEnabled();
  deliver();
  await expect(page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("button", { name: /^Playback\b/ })).toBeVisible();
  await expect(notLoaded(page)).toHaveCount(0);
  expect(asked).toBe(1);
});

test("Settings that is cut off again on the way: the page says so and Try again brings it", async ({ page }) => {
  await page.goto("/");
  // The check of the address is answered; each import is cut off, also under its new address.
  let imports = 0;
  await page.route(SETTINGS, (route) => {
    if (route.request().resourceType() !== "script") return route.continue();
    imports++;
    return route.abort("connectionreset");
  });
  await place(page, "Settings").click();
  await expect(tryAgain(page)).toBeEnabled();
  await expect(notLoaded(page)).not.toContainText("The app has an error on this page.");
  expect(imports).toBeGreaterThanOrEqual(2);
  await page.unroute(SETTINGS);
  await tryAgain(page).click();
  await expect(page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("button", { name: /^Playback\b/ })).toBeVisible();
});

test("Settings whose own code fails: the page says so without Try again, the error is reported, and the app stays", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await page.route(SETTINGS, (route) => route.fulfill({ contentType: "text/javascript", body: "const book = null; book.brokenPage;" }));
  await place(page, "Settings").click();
  await expect(notLoaded(page)).toContainText("The app has an error on this page.");
  await expect(notLoaded(page).getByRole("button")).toHaveCount(0);
  expect(errors).toHaveLength(1);
  await place(page, "Library").click();
  await expect(page.getByRole("heading", { level: 1, name: "Library", exact: true })).toBeVisible();
});
