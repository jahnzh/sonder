// Now playing as one screen with Listen and Read (#593): how the specs reach its faces. The mini player opens it on
// its face rule (Listen the first time, then the face last shown for the work on this device); the head's Listen or
// Read control switches faces. Read's head shows its controls only after a tap on the head or the foot (#932).
import { expect, type Locator, type Page } from "@playwright/test";
import { tapHead } from "./reader-controls";

export const nowPlaying = (page: Page) => page.getByRole("dialog", { name: "Now playing", exact: true });
/** The Listen face. */
export const listenFace = (page: Page) => page.locator(".now-playing-listen");
/** The Read face's reader. */
export const readFace = (page: Page) => page.locator(".now-playing-screen .reader-room");

/** Shows the Read face's controls (a tap on the head); at rest they are hidden. */
export async function showReadControls(page: Page) {
  const topbar = page.locator(".now-playing-screen .reader-topbar");
  if (await topbar.isVisible()) return;
  await tapHead(page, readFace(page));
  await expect(topbar).toBeVisible();
}

/** How a helper here clicks a button; a spec for a slow browser can give its own. */
type Click = (button: Locator) => Promise<void>;
const click: Click = (button) => button.click();

/** Opens Now playing from the mini player, on whichever face its rule picks; resolves to that face. */
export async function openNowPlaying(page: Page, press = click): Promise<"listen" | "read"> {
  await press(page.locator(".player-dock .dock-book"));
  await expect(nowPlaying(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => location.hash.split("/")[0])).toMatch(/^#(listen|read)$/);
  return (await page.evaluate(() => location.hash.split("/")[0])) === "#read" ? "read" : "listen";
}

/** Now playing on its Listen face, from the mini player. */
export async function openListen(page: Page) {
  if ((await openNowPlaying(page)) === "read") {
    await expect(page.locator(".now-playing-screen .reader-viewport")).toBeVisible();
    await showReadControls(page);
    await page.locator(".now-playing-screen .reader-topbar").getByRole("radio", { name: "Listen", exact: true }).click();
  }
  await expect(listenFace(page)).toBeVisible();
}

/** Now playing on its Read face, from the mini player: the reader that replaced "Open ebook reader". */
export async function openRead(page: Page, press = click) {
  if ((await openNowPlaying(page, press)) === "listen") {
    await expect(listenFace(page)).toBeVisible();
    await press(listenFace(page).getByRole("radio", { name: "Read", exact: true }));
  }
  await expect(page.locator(".now-playing-screen .reader-viewport")).toBeVisible();
}

/** The Audiobook page from Now playing (#593: "Audiobook" left it): Listen's book button, then the Book page's Audiobook row. */
export async function openAudiobookPage(page: Page) {
  await openListen(page);
  await listenFace(page).getByRole("button", { name: "Open this book’s page", exact: true }).click();
  const book = page.getByRole("region", { name: "Book", exact: true });
  await book.getByRole("button", { name: /^Audiobook / }).click();
  const audiobook = page.getByRole("region", { name: "Audiobook", exact: true });
  await expect(audiobook).toBeVisible();
  return audiobook;
}
