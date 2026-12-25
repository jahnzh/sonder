// @projects firefox, webkit-iphone-now-playing
// Now playing as one screen with Listen and Read (#593, spec #586 "Now playing: one screen, two faces" and "The
// Listen face"; board NowPlaying.dc.html), against the suite's own server at a phone's 390 by 844: the face rule,
// the addresses and history, the head, and the Listen face's rows (Plays from, Earlier positions, Keep on this
// device, Chapters), measured against the board.
// Saves to this device: in WebKit each test needs a persistent context to store a Blob in IndexedDB (#523, #596).
import { test, expect, type Page } from "./device-store";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { playFromContinue } from "./library-play";
import { expectPlaysDeviceCopy } from "./device-copy";
import {bookText,textFrame} from "./reader-view";
import { tapHead } from "./reader-controls";

test.use({ viewport: { width: 390, height: 844 } });

const imported: string[] = [];
test.afterEach(async ({ page }) => {
  for (const id of imported.splice(0)) expect((await page.request.delete(`/api/library/${id}`)).ok()).toBe(true);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** A book of its own for the run: an audiobook of two files and, unless `epub` is false, an EPUB. */
async function book(page: Page, name: string, { epub = true }: { epub?: boolean } = {}) {
  const title = `${name} ${randomUUID().slice(0, 8)}`;
  const audio = readFileSync("server/demo/alice-01.mp3");
  const response = await page.request.post("/api/import", {
    multipart: {
      title,
      author: "Faces QA",
      one: { name: "One.mp3", mimeType: "audio/mpeg", buffer: audio },
      two: { name: "Two.mp3", mimeType: "audio/mpeg", buffer: audio },
    } as never,
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  imported.push(id);
  const entry = (await (await page.request.get("/api/books")).json()).find((b: { id: string }) => b.id === id);
  if (epub) {
    const uploaded = await page.request.post(`/api/ebooks/import?workId=${entry.workId}`, {
      multipart: { file: { name: "Companion.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title }) } },
    });
    expect(uploaded.ok()).toBe(true);
  }
  return { id, title, workId: entry.workId as string, recordingId: entry.recordingId as string, tracks: entry.tracks as { id: string; duration: number }[] };
}

async function instrument(page: Page) {
  await page.addInitScript(() => {
    const elements: HTMLAudioElement[] = [];
    (window as unknown as { __audio: HTMLAudioElement[] }).__audio = elements;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) {
        super(src);
        elements.push(this);
      }
    };
  });
}
// The page has no audio element with a source for a moment after it opens; taking one at once fails the test for nothing.
const audioThere = (page: Page) => page.waitForFunction(() => (window as unknown as { __audio?: HTMLAudioElement[] }).__audio?.some((a) => !!a.src));
const audio = async (page: Page) => {
  await audioThere(page);
  return page.evaluate(() => {
    const element = (window as unknown as { __audio: HTMLAudioElement[] }).__audio.find((a) => !!a.src)!;
    return { position: element.currentTime, paused: element.paused, src: element.src };
  });
};
const seekAudio = async (page: Page, value: number) => {
  await audioThere(page);
  await page.evaluate((value) => {
    const element = (window as unknown as { __audio: HTMLAudioElement[] }).__audio.find((a) => !!a.src)!;
    element.currentTime = value;
    element.dispatchEvent(new Event("timeupdate"));
  }, value);
};

/**
 * Plays the book from the Library's Continue card and pauses it in the mini player. The Continue card plays without
 * leaving the Library (#577), so no entries of other pages stay ahead in the history the face tests count.
 */
async function playAndPause(page: Page, title: string) {
  await playFromContinue(page, title);
  const pause = page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true });
  await expect(pause).toBeVisible();
  await pause.click();
  await expect.poll(async () => (await audio(page)).paused).toBe(true);
}

const screen = (page: Page) => page.getByRole("dialog", { name: "Now playing", exact: true });
const faces = (page: Page) => screen(page).getByRole("radiogroup", { name: "Listen or read", exact: true });
const listen = (page: Page) => page.locator(".now-playing-listen");
/** The Read face's controls, shown by a tap on the head (#932); at rest they are hidden. */
async function showReadControls(page: Page) {
  const topbar = page.locator(".now-playing-screen .reader-topbar");
  if (await topbar.isVisible()) return;
  await tapHead(page, page.locator(".now-playing-screen .reader-room"));
  await expect(topbar).toBeVisible();
}
/**
 * Samples the place Listen's timeline shows on every frame until `shownPlaces` reads them: a source switch must
 * never show (or save) another place, even for a moment (#593 fix round: Firefox landed the device copy's seek short).
 */
const sampleShownPlace = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __shown: number[] | null };
    w.__shown = [];
    const tick = () => {
      if (!w.__shown) return;
      const slider = document.querySelector<HTMLInputElement>(".now-playing-listen .full-seek");
      if (slider) w.__shown.push(Number(slider.value));
      requestAnimationFrame(tick);
    };
    tick();
  });
const shownPlaces = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __shown: number[] | null };
    const shown = w.__shown ?? [];
    w.__shown = null;
    return shown;
  });
const hashOf = (page: Page) => page.evaluate(() => location.hash);
const historyLength = (page: Page) => page.evaluate(() => history.length);

test("the first opening is Listen; Read is remembered; a face switch replaces the entry and Back closes Now playing", async ({ page }) => {
  await instrument(page);
  const { title, workId } = await book(page, "Faces story");
  await page.goto("/");
  await playAndPause(page, title);
  const before = await historyLength(page);
  // The mini player opens Now playing by the face rule: Listen the first time.
  await page.locator(".dock-book").click();
  await expect(screen(page)).toBeVisible();
  await expect.poll(() => hashOf(page)).toBe(`#listen/${encodeURIComponent(workId)}`);
  expect(await historyLength(page)).toBe(before + 1);
  await expect(faces(page).getByRole("radio", { name: "Listen", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(listen(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
  // Read replaces the entry: the history does not grow.
  await faces(page).getByRole("radio", { name: "Read", exact: true }).click();
  await expect.poll(() => hashOf(page)).toBe(`#read/${encodeURIComponent(workId)}`);
  expect(await historyLength(page)).toBe(before + 1);
  await expect(bookText(page,".now-playing-screen").getByText("Alice was beginning", { exact: false })).toBeVisible();
  await expect(screen(page).locator(".now-playing-transport, .now-playing-place, .now-playing-cover")).toHaveCount(0);
  await expect(screen(page).locator(".reader-room")).toBeVisible();
  // The face control is in the reader's head, with the controls shown (a tap on the head, #932).
  await showReadControls(page);
  await expect(page.locator(".now-playing-screen .reader-topbar").getByRole("radiogroup", { name: "Listen or read", exact: true })).toHaveCount(1);
  // Back closes Now playing, back to the Library it was opened over.
  await page.goBack();
  await expect(screen(page)).toBeHidden();
  await expect.poll(() => hashOf(page)).toBe("#library");
  // Reopening opens the face last shown: Read.
  await page.locator(".dock-book").click();
  await expect.poll(() => hashOf(page)).toBe(`#read/${encodeURIComponent(workId)}`);
  await expect(textFrame(page.locator(".now-playing-screen"))).toBeVisible();
  await showReadControls(page);
  await expect(faces(page).getByRole("radio", { name: "Read", exact: true })).toHaveAttribute("aria-checked", "true");
  // The last face is kept on this device for the account and the work; nothing else holds it.
  expect(await page.evaluate((workId) => localStorage.getItem(`face:${workId}`), workId)).toBe("read");
  // Listen again, and Close (the head's control) goes back as Back does.
  await faces(page).getByRole("radio", { name: "Listen", exact: true }).click();
  await expect.poll(() => hashOf(page)).toBe(`#listen/${encodeURIComponent(workId)}`);
  await screen(page).getByRole("button", { name: "Close now playing", exact: true }).click();
  await expect(screen(page)).toBeHidden();
  await expect.poll(() => hashOf(page)).toBe("#library");
  await page.locator(".dock-book").click();
  await expect.poll(() => hashOf(page)).toBe(`#listen/${encodeURIComponent(workId)}`);
});

test("the head's book button opens the Book page; a reload keeps the face", { tag: "@smoke" }, async ({ page }) => {
  await instrument(page);
  const { title, workId } = await book(page, "Head story");
  await page.goto("/");
  await playAndPause(page, title);
  await page.locator(".dock-book").click();
  await expect(listen(page)).toBeVisible();
  await page.reload();
  await expect(screen(page)).toBeVisible();
  await expect(faces(page).getByRole("radio", { name: "Listen", exact: true })).toHaveAttribute("aria-checked", "true");
  await screen(page).getByRole("button", { name: "Open this book’s page", exact: true }).click();
  await expect(screen(page)).toBeHidden();
  await expect.poll(() => hashOf(page)).toBe(`#book/${encodeURIComponent(workId)}`);
  await expect(page.getByRole("region", { name: "Book", exact: true })).toBeVisible();
  // Back returns to Listen.
  await page.goBack();
  await expect(listen(page)).toBeVisible();
});

test("a book without an EPUB has no Read face: it opens on Listen and Read leads to Get ebook", async ({ page }) => {
  await instrument(page);
  const { title, workId } = await book(page, "Audio only story", { epub: false });
  await page.goto(`/#read/${encodeURIComponent(workId)}`);
  // An address of a face the book does not have shows the other face in its place.
  await expect.poll(() => hashOf(page)).toBe(`#listen/${encodeURIComponent(workId)}`);
  await expect(listen(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
  const read = faces(page).getByRole("radio", { name: "Read", exact: true });
  // The suite's user is the administrator: Read opens Get ebook.
  await expect(read).toBeEnabled();
  await read.click();
  await expect.poll(() => hashOf(page)).toBe(`#book/${encodeURIComponent(workId)}/get/ebook`);
});

test("a book without a recording opens on Read; Listen leads to Get audiobook", async ({ page }) => {
  const name = `Ebook only ${randomUUID().slice(0, 8)}`;
  const response = await page.request.post("/api/ebooks/import", {
    multipart: { file: { name: `${name}.epub`, mimeType: "application/epub+zip", buffer: await readerFixture({ title: name }) } },
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  const ebook = ((await (await page.request.get("/api/ebooks")).json()) as { id: string; workId: string }[]).find((e) => e.id === id)!;
  try {
    await page.goto(`/#listen/${encodeURIComponent(ebook.workId)}`);
    // An address of Listen for a book without a recording shows Read in its place.
    await expect.poll(() => hashOf(page)).toBe(`#read/${encodeURIComponent(ebook.workId)}`);
    await expect(bookText(page,".now-playing-screen").getByText("Alice was beginning", { exact: false })).toBeVisible();
    // No mini player for it: the dock, if any, holds another book.
    await expect(page.locator(".player-dock").filter({ hasText: name })).toHaveCount(0);
    await showReadControls(page);
    await faces(page).getByRole("radio", { name: "Listen", exact: true }).click();
    await expect.poll(() => hashOf(page)).toBe(`#book/${encodeURIComponent(ebook.workId)}/get/audiobook`);
  } finally {
    await page.request.delete(`/api/works/${encodeURIComponent(ebook.workId)}/library`);
  }
});

test("for someone who is not the administrator a face the book does not have leads to its Get sheet too (#966)", async ({ page }) => {
  const { title, workId } = await book(page, "Member audio story", { epub: false });
  await page.route("**/api/auth/status", (route) =>
    route.fulfill({ json: { required: true, authenticated: true, user: { id: 1, username: "reader", role: "user" } } }),
  );
  await page.goto(`/#listen/${encodeURIComponent(workId)}`);
  await expect(listen(page).getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(faces(page).getByRole("radio", { name: "Listen", exact: true })).toHaveAttribute("aria-checked", "true");
  await expect(faces(page).getByRole("radio", { name: "Read", exact: true })).toBeEnabled();
  await faces(page).getByRole("radio", { name: "Read", exact: true }).click();
  await expect.poll(() => hashOf(page)).toBe(`#book/${encodeURIComponent(workId)}/get/ebook`);
});

test("Listen at 390 by 844: the rows in the board's order with their names and tooltips, and the transport's sizes", async ({ page }) => {
  await instrument(page);
  const { title } = await book(page, "Board story");
  await page.goto("/");
  await playAndPause(page, title);
  await page.locator(".dock-book").click();
  const face = listen(page);
  await expect(face).toBeVisible();
  const box = async (locator: ReturnType<Page["locator"]>) => (await locator.boundingBox())!;
  // The head: Close, Listen or Read (136 wide), the book's page; 44 high, 16 from the window's edges.
  const close = await box(face.getByRole("button", { name: "Close now playing", exact: true }));
  const control = await box(faces(page));
  const bookButton = await box(face.getByRole("button", { name: "Open this book’s page", exact: true }));
  expect([close.x, close.y, close.width, close.height]).toEqual([16, 16, 44, 44]);
  expect(Math.round(control.width)).toBe(136);
  expect(Math.round(control.height)).toBe(44);
  expect(Math.round(bookButton.x + bookButton.width)).toBe(374);
  expect(Math.round(bookButton.height)).toBe(44);
  // The artwork scales above the title, with book time distinct from the seek range.
  const cover = await box(face.locator(".now-playing-cover"));
  expect(cover.width).toBeGreaterThan(240);
  expect(cover.height).toBeCloseTo(cover.width, 0);
  expect(cover.y + cover.height).toBeLessThanOrEqual((await box(face.locator("h1"))).y);
  await expect(face.locator(".now-playing-left")).toHaveText(/left in book$/);
  await expect(face.locator(".now-playing-chapter")).toBeVisible();
  // The transport: −30 and +30 at 56, Play at 72, centred with room for chapter jumps.
  const back = await box(face.getByRole("button", { name: "Rewind 30 seconds", exact: true }));
  const play = await box(face.getByRole("button", { name: "Play", exact: true }));
  const forward = await box(face.getByRole("button", { name: "Forward 30 seconds", exact: true }));
  expect([back.width, back.height, play.width, play.height, forward.width, forward.height].map(Math.round)).toEqual([56, 56, 72, 72, 56, 56]);
  const previous = await box(face.getByRole("button", { name: "Previous chapter", exact: true }));
  const next = await box(face.getByRole("button", { name: "Next chapter", exact: true }));
  expect(previous.width).toBeGreaterThanOrEqual(44);
  expect(next.width).toBeGreaterThanOrEqual(44);
  expect(previous.x + previous.width).toBeLessThan(back.x);
  expect(back.x + back.width).toBeLessThan(play.x);
  expect(play.x + play.width).toBeLessThan(forward.x);
  expect(forward.x + forward.width).toBeLessThan(next.x);
  expect(Math.abs(play.x + play.width / 2 - 195)).toBeLessThan(1);
  // The order from the top: head, intro, timeline, transport, then the two groups.
  const top = async (selector: string) => (await box(face.locator(selector).first())).y;
  const order = [await top(".now-playing-head"), await top(".now-playing-intro"), await top(".now-playing-timeline"), await top(".now-playing-transport")];
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  // The rows, in order, by their names.
  const rows = face.locator(".part-group-card > li, .part-group > ul > li, ul.part-group-list > li");
  const names = await face.locator("li").evaluateAll((items) =>
    items.map((item) => (item.querySelector(".part-row-label, .part-file-row-name")?.textContent ?? "").trim()).filter(Boolean),
  );
  expect(names).toEqual(["Speed", "Sleep timer", "Chapters", "Plays from", "Earlier positions", "Keep on this device"]);
  void rows;
  // Each row is 52 high at least, the transport rows' controls 44.
  for (const name of ["Speed", "Plays from", "Earlier positions"]) {
    const row = face.locator("li").filter({ has: page.getByText(name, { exact: true }) }).first();
    expect(Math.round((await box(row)).height)).toBeGreaterThanOrEqual(52);
  }
  // The tooltips, as the board's: Speed, Plays from, Earlier positions, Keep on this device.
  const tips: [string, string][] = [
    ["Speed", "Remembered for this recording on this device. Other recordings use the default from Settings."],
    ["Plays from", "Automatic uses the device copy when there is one, then the server copy, then the original stream. Changing it keeps your place."],
    ["Earlier positions", "Where you were before a jump. Kept on this device for 24 hours, up to 20 places for each recording."],
    ["Keep on this device", "On: this device keeps the audiobook, the ebook and the reading sync, and saves what arrives later, so the book works without a connection. Off removes them from this device only, after asking. Your place is kept."],
  ];
  for (const [name, text] of tips) {
    await face.getByRole("button", { name: `About ${name}`, exact: true }).click();
    await expect(page.getByRole("tooltip").or(page.getByRole("dialog", { name: `About ${name}` }))).toContainText(text);
    await page.keyboard.press("Escape");
  }
  // The values: Speed's stepper, the sleep timer Off, the current chapter, Plays from Automatic, Undo a jump.
  await expect(face.getByRole("spinbutton", { name: "Playback speed", exact: true })).toBeVisible();
  await expect(face.getByRole("button", { name: "Sleep timer Off", exact: true })).toBeVisible();
  await expect(face.getByRole("button", { name: "Plays from", exact: true })).toHaveText("Automatic");
  await expect(face.getByRole("button", { name: "Earlier positions", exact: true })).toHaveText("Undo a jump");
  await expect(face.getByRole("switch", { name: "Keep on this device", exact: true })).toBeVisible();
  // What left Now playing: Playback options, Title page, Manage versions and sources, the volume, the keyboard help.
  for (const gone of ["Playback options", "Title page", "Manage versions and sources", "Volume", "Mute", "Keyboard shortcuts", "Open ebook reader"])
    await expect(page.getByRole("button", { name: gone, exact: true }).or(page.getByRole("slider", { name: gone, exact: true }))).toHaveCount(0);
  await expect(page.locator(".player-dock").getByRole("button", { name: "Open ebook reader", exact: true })).toHaveCount(0);
  await page.screenshot({ path: `artifacts/now-playing-listen-390-${test.info().project.name}.png` });
  // The same screen at a desktop width, and the Read face at both sizes: screenshots for the report.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(face.getByRole("button", { name: "Close now playing", exact: true })).toBeVisible();
  await page.screenshot({ path: `artifacts/now-playing-listen-1280-${test.info().project.name}.png` });
  await faces(page).getByRole("radio", { name: "Read", exact: true }).click();
  const text = bookText(page,".now-playing-screen").getByText("Alice was beginning", { exact: false });
  await expect(text).toBeVisible();
  await showReadControls(page);
  await page.screenshot({ path: `artifacts/now-playing-read-1280-${test.info().project.name}.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(text).toBeVisible();
  await showReadControls(page);
  await page.screenshot({ path: `artifacts/now-playing-read-390-${test.info().project.name}.png` });
});

test("Previous chapter and Next chapter play the chapter beside the current one, end with the book and fit a 320 wide phone", async ({ page }) => {
  await instrument(page);
  const { title, tracks } = await book(page, "Jump story", { epub: false });
  await page.goto("/");
  await playAndPause(page, title);
  await page.locator(".dock-book").click();
  const face = listen(page);
  const previous = face.getByRole("button", { name: "Previous chapter", exact: true });
  const next = face.getByRole("button", { name: "Next chapter", exact: true });
  const plays = () =>
    page.evaluate(() => (window as unknown as { __audio: HTMLAudioElement[] }).__audio.filter((a) => !a.paused).map((a) => a.src).join(" "));
  await expect(next).toBeEnabled();
  await expect(previous).toBeDisabled();
  await next.focus();
  await page.keyboard.press("Enter");
  await expect.poll(plays).toContain(tracks[1].id);
  await expect(next).toBeDisabled();
  await previous.click();
  await expect.poll(plays).toContain(tracks[0].id);
  await expect(previous).toBeDisabled();
  // Even on a short, narrow screen all five controls fit beside each other.
  await page.setViewportSize({ width: 320, height: 568 });
  const transport = face.locator(".now-playing-transport");
  const narrow = (await transport.boundingBox())!;
  expect(narrow.x).toBeGreaterThanOrEqual(0);
  expect(narrow.x + narrow.width).toBeLessThanOrEqual(320);
  expect(await transport.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Beside a desktop's chapter list there are no such buttons.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(face.getByRole("navigation", { name: "Chapters", exact: true })).toBeVisible();
  await expect(next).toHaveCount(0);
});

/** Marks the two files of `book`: three chapters in the first and two in the second, at these seconds. */
async function mark(page: Page, recordingId: string, starts: number[]) {
  const chapters = starts.map((start, index) => ({ title: `Part ${index + 1}`, start }));
  expect((await page.request.put(`/api/recordings/${recordingId}/chapters`, { data: { chapters } })).ok()).toBe(true);
}

test.describe("answers of the server that are slow, fail or are changed", () => {
  // Else the service worker makes the requests, past the page's routes.
  test.use({ serviceWorkers: "block" });

  test("quick presses on Next and Previous chapter add up while the player loads, across a file", async ({ page }) => {
    await instrument(page);
    const { title, recordingId, tracks } = await book(page, "Quick story", { epub: false });
    const second = tracks[0].duration;
    await mark(page, recordingId, [0, 10, 20, second, second + 10]);
    await page.goto("/");
    await playAndPause(page, title);
    await page.locator(".dock-book").click();
    const face = listen(page);
    const line = face.locator(".now-playing-chapter");
    await expect(line).toHaveText("Part 1");
    // Every answer of the server takes 0.7 s from here.
    await page.route("**/api/**", async (route) => {
      await new Promise((done) => setTimeout(done, 700));
      await route.continue().catch(() => {});
    });
    const press = (name: string, times: number) =>
      face.getByRole("button", { name, exact: true }).evaluate(async (button: HTMLButtonElement, times) => {
        for (let n = 0; n < times; n++) {
          button.click();
          await new Promise((done) => setTimeout(done, 150));
        }
      }, times);
    const plays = async () => {
      const now = await audio(page);
      return { file: tracks.findIndex((t) => now.src.includes(t.id)) + 1, paused: now.paused, near: Math.floor(now.position / 10) * 10 };
    };
    await press("Next chapter", 4);
    await expect(line).toHaveText("Part 5");
    await expect.poll(plays).toEqual({ file: 2, paused: false, near: 10 });
    await expect(face.getByRole("button", { name: "Next chapter", exact: true })).toBeDisabled();
    await press("Previous chapter", 3);
    await expect(line).toHaveText("Part 2");
    await expect.poll(plays).toEqual({ file: 1, paused: false, near: 10 });
    // Another way to a chapter ends the count: from the one chosen in Chapters, Next is the one after it.
    await press("Next chapter", 2);
    await face.getByRole("button", { name: /^Chapters / }).click();
    await page.getByRole("list", { name: "Chapters", exact: true }).getByRole("button", { name: /^Part 1/ }).click();
    await expect(line).toHaveText("Part 1");
    await press("Next chapter", 1);
    await expect(line).toHaveText("Part 2");
    await expect.poll(plays).toEqual({ file: 1, paused: false, near: 10 });
  });

  test("a press on Next chapter that fails to load is not counted again", async ({ page }) => {
    await instrument(page);
    const { title, recordingId, tracks } = await book(page, "Failed story", { epub: false });
    const second = tracks[0].duration;
    await mark(page, recordingId, [0, second, second + 10, second + 20]);
    await page.goto("/");
    await playAndPause(page, title);
    await page.locator(".dock-book").click();
    const face = listen(page);
    const line = face.locator(".now-playing-chapter");
    const next = face.getByRole("button", { name: "Next chapter", exact: true });
    await page.route((url) => decodeURIComponent(url.pathname) === `/api/media/${tracks[1].id}`, (route) => route.abort());
    await next.click();
    await expect(face.getByRole("alert")).toBeVisible();
    await expect(line).toHaveText("Part 2");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await next.click();
    await expect(line).toHaveText("Part 3");
    await expect.poll(async () => (await audio(page)).paused).toBe(false);
  });

  test("with chapters at one second, Previous and Next chapter go from the chapter the line names", async ({ page }) => {
    await instrument(page);
    const { title, recordingId, tracks } = await book(page, "Same second", { epub: false });
    await mark(page, recordingId, [0, 10, 10.25, 10.5, tracks[0].duration]);
    // Only a file's own markers can share a second, not chapters given by hand: the answers put these three at 10.
    await page.route(/\/api\/(library|books|works)/, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      // Without the tag of an answer it holds the browser gets a whole one, never a 304.
      const headers = await route.request().allHeaders();
      delete headers["if-none-match"];
      const answer = await route.fetch({ headers });
      await route.fulfill({ response: answer, body: (await answer.text()).replace(/"(start|end)":10\.(25|5)(?=[,}])/g, '"$1":10') });
    });
    await page.goto("/");
    await playAndPause(page, title);
    await page.locator(".dock-book").click();
    const face = listen(page);
    const line = face.locator(".now-playing-chapter");
    const previous = face.getByRole("button", { name: "Previous chapter", exact: true });
    const next = face.getByRole("button", { name: "Next chapter", exact: true });
    await next.click();
    await expect(line).toHaveText("Part 4");
    await expect(previous).toBeEnabled();
    await next.click();
    await expect(line).toHaveText("Part 5");
    await expect(next).toBeDisabled();
    await previous.click();
    await expect(line).toHaveText("Part 4");
    await previous.click();
    await expect(line).toHaveText("Part 1");
    await expect(previous).toBeDisabled();
  });
});

for (const [width, height] of [[320, 568], [360, 640]]) {
  test(`Play is whole without scrolling at ${width} by ${height} between a status bar of 24 and a bottom bar of 48`, async ({ page }) => {
    await instrument(page);
    await page.setViewportSize({ width, height });
    for (const [name, lines] of [["Tale", 1], ["The longest road to", 2]] as const) {
      const { title } = await book(page, name, { epub: false });
      await page.goto("/");
      await page.evaluate(() => {
        document.documentElement.style.setProperty("--sonder-safe-top", "24px");
        document.documentElement.style.setProperty("--sonder-safe-bottom", "48px");
      });
      await playAndPause(page, title);
      await page.locator(".dock-book").click();
      const face = listen(page);
      const play = face.locator(".now-playing-play");
      await expect(play).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const heading = (await face.getByRole("heading", { level: 1 }).boundingBox())!;
      expect(Math.round(heading.height / 34)).toBe(lines);
      const box = (await play.boundingBox())!;
      const cover = (await face.locator(".now-playing-cover").boundingBox())!;
      expect(await face.evaluate((el) => el.scrollTop)).toBe(0);
      expect(box.height).toBe(72);
      expect(box.y + box.height).toBeLessThanOrEqual(height - 48);
      expect(cover.width).toBeGreaterThanOrEqual(88);
      expect(cover.height).toBeCloseTo(cover.width, 0);
    }
  });
}

test("the sleep timer picker offers today's choices and the row shows the minutes left", async ({ page }) => {
  await instrument(page);
  const { title } = await book(page, "Sleep story");
  await page.goto("/");
  await playAndPause(page, title);
  await page.locator(".dock-book").click();
  await listen(page).getByRole("button", { name: "Sleep timer Off", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Sleep timer", exact: true });
  await expect(picker.getByRole("radio")).toHaveText(["Off", "5 minutes", "15 minutes", "30 minutes", "45 minutes", "60 minutes", "End of chapter"]);
  const fade = picker.getByRole("switch", { name: "Fade out", exact: true });
  await expect(fade).toHaveAttribute("aria-checked", "false");
  await fade.click();
  await expect(fade).toHaveAttribute("aria-checked", "true");
  await picker.getByRole("radio", { name: "15 minutes", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(listen(page).getByRole("button", { name: /^Sleep timer 1[45] min$/ })).toBeVisible();
  await page.reload();
  await expect(listen(page)).toBeVisible();
  await listen(page).getByRole("button", { name: "Sleep timer Off", exact: true }).click();
  await expect(fade).toHaveAttribute("aria-checked", "true");
  await picker.getByRole("button", { name: "Done", exact: true }).click();
  await faces(page).getByRole("radio", { name: "Read", exact: true }).click();
  await showReadControls(page);
  await page.locator(".now-playing-screen .reader-player").getByRole("button", { name: /^Sleep timer: / }).click();
  const readerFade = page.getByRole("group", { name: "Sleep timer", exact: true }).getByRole("button", { name: "Fade out", exact: true });
  await expect(readerFade).toHaveAttribute("aria-pressed", "true");
  await readerFade.click();
  await expect(readerFade).toHaveAttribute("aria-pressed", "false");
});

test("sleep fades the actual web player and restores its volume after a seek", async ({ page }) => {
  await instrument(page);
  const { title, recordingId, tracks } = await book(page, "Sleep fade", { epub: false });
  await page.goto("/");
  await playFromContinue(page, title);
  await expect(page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await audioThere(page);
  await page.evaluate(() => {
    const element = (window as any).__audio.find((item: HTMLAudioElement) => item.src) as HTMLAudioElement;
    element.volume = 0.8;
  });
  await page.locator(".dock-book").click();
  await page.clock.install();
  await listen(page).getByRole("button", { name: "Sleep timer Off", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Sleep timer", exact: true });
  await picker.getByRole("switch", { name: "Fade out", exact: true }).click();
  await picker.getByRole("radio", { name: "5 minutes", exact: true }).click();
  const volume = () => page.evaluate(() => ((window as any).__audio.find((item: HTMLAudioElement) => item.src) as HTMLAudioElement).volume);
  await page.clock.fastForward(270_000);
  expect(await volume()).toBeCloseTo(0.8, 1);
  await page.clock.runFor(15_000);
  expect(await volume()).toBeGreaterThan(0.3);
  expect(await volume()).toBeLessThan(0.5);
  await page.evaluate(() => {
    const element = (window as any).__audio.find((item: HTMLAudioElement) => item.src) as HTMLAudioElement;
    element.volume = 0.6;
  });
  await page.clock.runFor(200);
  expect(await volume()).toBeGreaterThan(0.2);
  expect(await volume()).toBeLessThan(0.4);
  await seekAudio(page, 90);
  await page.clock.runFor(15_200);
  await expect.poll(async () => (await audio(page)).paused).toBe(true);
  expect(await volume()).toBeCloseTo(0.6, 1);
  await expect.poll(async () => {
    const saved = (await (await page.request.get(`/api/progress/${encodeURIComponent(recordingId)}`)).json()).progress;
    return saved?.trackId === tracks[0].id && saved.position >= 90 && saved.position < 95;
  }).toBe(true);
});

test("cancelling or extending a fade restores volume without pausing at the old deadline", async ({ page }) => {
  await instrument(page);
  const { title } = await book(page, "Sleep fade change", { epub: false });
  await page.goto("/");
  await playFromContinue(page, title);
  await expect(page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await audioThere(page);
  await page.evaluate(() => { ((window as any).__audio.find((item: HTMLAudioElement) => item.src) as HTMLAudioElement).volume = 0.8; });
  await page.locator(".dock-book").click();
  await page.clock.install();
  const face = listen(page);
  const picker = page.getByRole("dialog", { name: "Sleep timer", exact: true });
  await face.getByRole("button", { name: "Sleep timer Off", exact: true }).click();
  await picker.getByRole("switch", { name: "Fade out", exact: true }).click();
  await picker.getByRole("radio", { name: "5 minutes", exact: true }).click();
  const volume = () => page.evaluate(() => ((window as any).__audio.find((item: HTMLAudioElement) => item.src) as HTMLAudioElement).volume);
  await page.clock.fastForward(285_000);
  expect(await volume()).toBeLessThan(0.5);
  await face.getByRole("button", { name: /^Sleep timer / }).click();
  await picker.getByRole("radio", { name: "Off", exact: true }).click();
  await page.clock.runFor(600);
  expect(await volume()).toBeCloseTo(0.8, 1);
  await page.clock.fastForward(16_000);
  expect((await audio(page)).paused).toBe(false);
  await face.getByRole("button", { name: "Sleep timer Off", exact: true }).click();
  await picker.getByRole("radio", { name: "5 minutes", exact: true }).click();
  await page.clock.fastForward(285_000);
  expect(await volume()).toBeLessThan(0.5);
  await face.getByRole("button", { name: /^Sleep timer / }).click();
  await picker.getByRole("radio", { name: "15 minutes", exact: true }).click();
  await page.clock.runFor(600);
  expect(await volume()).toBeCloseTo(0.8, 1);
  await page.clock.fastForward(16_000);
  expect((await audio(page)).paused).toBe(false);
});

for (const boundary of ["an embedded marker", "the next file", "a marker inside the next file"]) {
  test(`chapter timer stops at ${boundary} and resumes there`, async ({ page }) => {
    await instrument(page);
    const { title, recordingId, tracks } = await book(page, "Chapter timer", { epub: false });
    const embedded = boundary === "an embedded marker";
    const start = embedded ? 20 : boundary === "the next file" ? 0 : 1.5;
    if (start > 0) {
      const response = await page.request.put(`/api/recordings/${recordingId}/chapters`, {
        data: { chapters: [{ title: "First", start: 0 }, { title: "Second", start: embedded ? start : tracks[0].duration + start }] },
      });
      expect(response.ok()).toBe(true);
    }
    await page.goto("/");
    await playAndPause(page, title);
    await page.locator(".dock-book").click();
    const face = listen(page);
    const off = face.getByRole("button", { name: "Sleep timer Off", exact: true });
    await off.click();
    await page.getByRole("radio", { name: "End of chapter" }).click();
    await expect(face.getByRole("button", { name: "Sleep timer End of chapter" })).toBeVisible();
    await face.getByRole("button", { name: "Faster", exact: true }).click();
    const duration = await page.evaluate(() => (window as any).__audio.find((a: HTMLAudioElement) => a.src).duration);
    await seekAudio(page, (embedded ? 20 : duration) - 1);
    const play = face.getByRole("button", { name: "Play", exact: true });
    await play.click();
    await expect(off).toBeVisible();
    await expect.poll(async () => (await audio(page)).src).toContain(tracks[embedded ? 0 : 1].id);
    await expect(play).toBeVisible();
    expect((await audio(page)).paused).toBe(true);
    await expect.poll(async () => (await audio(page)).position).toBeCloseTo(start, 1);
    await expect.poll(async () => {
      const answer = await (await page.request.get(`/api/progress/${encodeURIComponent(recordingId)}`)).json();
      const saved = answer.progress;
      return saved?.trackId === tracks[embedded ? 0 : 1].id && Math.abs(saved.position - start) < 0.2;
    }).toBe(true);
    await play.click();
    await expect.poll(async () => (await audio(page)).position).toBeGreaterThan(start + 0.25);
  });
}

test("Plays from switches the source and keeps the place; the Keep switch works from Listen", async ({ page }) => {
  await instrument(page);
  const { title, tracks } = await book(page, "Source story");
  await page.goto("/");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await playAndPause(page, title);
  await seekAudio(page, 40);
  await page.locator(".dock-book").click();
  const face = listen(page);
  // Keep on this device from Listen: the switch and its line, as on the Book page.
  const keep = face.getByRole("switch", { name: "Keep on this device", exact: true });
  await keep.click();
  await expect(keep).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#listen-keep-line")).toHaveText(/^Audiobook and ebook · /, { timeout: 30_000 });
  // Plays from: the Audiobook page's picker; a choice switches the source and keeps the place.
  const playsFrom = face.getByRole("button", { name: "Plays from", exact: true });
  await playsFrom.click();
  const picker = page.getByRole("dialog", { name: "Plays from", exact: true });
  await sampleShownPlace(page);
  await picker.getByRole("radio", { name: "Device copy", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(playsFrom).toHaveText("Device copy");
  // The device copy plays: the service worker's address of the stored chunks (#783), answered by the worker itself.
  await expectPlaysDeviceCopy(page, async () => (await audio(page)).src, tracks[0].id);
  // The place holds through the switch; a first seek that lands short (Firefox and a Blob URL of the copy) is sought
  // again once the bytes are read (src/seek-landing.ts).
  await expect.poll(async () => (await audio(page)).position).toBeCloseTo(40, 0);
  expect((await audio(page)).paused).toBe(true);
  await playsFrom.click();
  await picker.getByRole("radio", { name: "Server copy", exact: true }).click();
  await expect.poll(async () => (await audio(page)).src).toContain(`/api/media/${tracks[0].id}?source=server`);
  await expect.poll(async () => (await audio(page)).position).toBeCloseTo(40, 0);
  // The place shown never moved during either switch.
  const shown = await shownPlaces(page);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.filter((value) => Math.abs(value - 40) > 1)).toEqual([]);
  // Off asks in place, as on the Book page; Remove turns it off.
  await keep.click();
  const question = face.getByRole("group", { name: "Turn off Keep on this device", exact: true });
  await expect(question).toContainText("from this device?");
  await question.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(keep).toHaveAttribute("aria-checked", "false");
});

test("Earlier positions opens Position history and restores an entry; Chapters from Listen moves the narration and is recorded", async ({ page }) => {
  await instrument(page);
  const { title, tracks } = await book(page, "History story");
  await page.goto("/");
  await playAndPause(page, title);
  await seekAudio(page, 30);
  await page.locator(".dock-book").click();
  const face = listen(page);
  await expect(face).toBeVisible();
  // Chapters: the recording's chapters with their lengths, the current one marked.
  await face.getByRole("button", { name: /^Chapters / }).click();
  const chapters = page.getByRole("list", { name: "Chapters", exact: true });
  await expect(chapters.getByRole("button")).toHaveCount(2);
  await expect(chapters.getByRole("button").first()).toHaveAttribute("aria-current", "true");
  await expect(chapters.getByRole("button").nth(1)).toContainText(/\d+:\d\d$/);
  await expect(page.getByRole("radiogroup", { name: "Chapters or bookmarks" })).toHaveCount(0);
  // A row moves the narration there and returns to Listen.
  await chapters.getByRole("button").nth(1).click();
  await expect(face).toBeVisible();
  await expect.poll(async () => (await audio(page)).src).toContain(`/api/media/${tracks[1].id}`);
  // Earlier positions: today's Position history, with the place the chapter jump left.
  await face.getByRole("button", { name: "Earlier positions", exact: true }).click();
  const history = page.getByRole("dialog", { name: "Position history", exact: true });
  const entry = history.getByRole("button", { name: /^Chapter · 0:3\d/ });
  await expect(entry).toBeVisible();
  await entry.click();
  await expect(history).toBeHidden();
  await expect.poll(async () => (await audio(page)).src).toContain(`/api/media/${tracks[0].id}`);
  await expect.poll(async () => Math.round((await audio(page)).position)).toBeGreaterThanOrEqual(29);
  expect(Math.round((await audio(page)).position)).toBeLessThanOrEqual(32);
});
