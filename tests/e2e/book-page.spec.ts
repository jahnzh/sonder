// @projects firefox, mobile-iphone-slice13, webkit-iphone-now-playing, mobile-iphone-series, mobile-iphone-slice14
// The Book page (#532, spec #526 "The Book page"; boards Book, BookMore, BookGetting, BookSeries): `#book/<workId>`.
// A book with both files and a ready reading sync, one whose audiobook is downloading, the place line in each, Listen
// and Read, the rows that open the Audiobook and Ebook pages, the series line, Mark as finished and back, Remove from
// library (asks once, Cancel sends nothing, the work's DELETE), the heart and the Favorites filter, the This device
// switch, a Library book without a connection, Back, and the measures against the boards at phone size and desktop.
// Saves to this device: in WebKit each test needs a persistent context to store a Blob in IndexedDB (#523, #596).
import type { Request } from "@playwright/test";
import { test, expect, type Page } from "./device-store";
import { mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { skipWithoutBlobStore } from "./mobile";

test.use({ serviceWorkers: "block" });

const OUT = "OUT";
mkdirSync(OUT, { recursive: true });

// Every work a test imports leaves the library after it, so a repeat on one server finds one book of each title and
// a book played here is not the Library's featured book for the specs that run next (#645).
const made: string[] = [];
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const workId of made.splice(0))
    expect((await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

const unique = (title: string) => `${title} ${randomUUID().slice(0, 8)}`;
type Made = { id: string; workId: string; recordingId: string; tracks: { id: string; duration: number }[]; title: string; ebookId: string | null };

/** A real book: an imported recording, and with `ebook` an EPUB imported into its work. */
async function importBook(page: Page, title: string, ebook = true): Promise<Made> {
  const response = await page.request.post("/api/import", {
    multipart: { title, author: "Book page QA", file: { name: "Chapter.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
  });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id as string;
  const book = (await (await page.request.get("/api/books")).json()).find((b: { id: string }) => b.id === id);
  made.push(book.workId);
  let ebookId: string | null = null;
  if (ebook) {
    const imported = await page.request.post(`/api/ebooks/import?workId=${encodeURIComponent(book.workId)}`, {
      multipart: { file: { name: "Companion.epub", mimeType: "application/epub+zip", buffer: await readerFixture() } },
    });
    expect(imported.ok()).toBe(true);
    const work = await (await page.request.get(`/api/works/${encodeURIComponent(book.workId)}`)).json();
    ebookId = work.ebooks[0].id;
  }
  return { id, workId: book.workId, recordingId: book.recordingId, tracks: book.tracks, title, ebookId };
}

/**
 * Answers the library by work (and the work's own read) with `change` applied to the work: a state the suite's
 * server cannot make for real (a ready reading sync, a download on its way, a series). The entity tag is dropped,
 * so the store always takes the changed answer.
 */
async function routeWork(page: Page, workId: string, change: (work: any) => any) {
  await page.route("**/api/library", async (route) => {
    const headers = { ...route.request().headers() };
    delete headers["if-none-match"];
    const response = await route.fetch({ headers });
    const works = await response.json();
    const next = works.map((work: any) => (work.workId === workId ? change(work) : work));
    await route.fulfill({ status: 200, contentType: "application/json", json: next }).catch(() => {});
  });
  await page.route(`**/api/works/${encodeURIComponent(workId)}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: change(await response.json()) }).catch(() => {});
  });
}
const readySync = (book: Made) => (work: any) => ({
  ...work,
  description: "A long description of the book. ".repeat(20),
  readingSync: [
    { id: "job-ready", ebookId: book.ebookId, recordingId: book.recordingId, status: "ready", progress: 1, engine: "book", error: null, warning: null, fingerprint: "", audioFingerprint: "", updatedAt: 1, createdAt: 1, coverage: 1, intervalCount: 12, outcome: "mapped" },
  ],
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
        // Where playback started: the position at its first "playing", which a poll of the running position can miss.
        this.addEventListener("playing", () => ((this as any).__startedAt ??= this.currentTime));
      }
    };
  });
}
const audioState = (page: Page) =>
  page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find((a) => !!a.src);
    return audio ? { position: audio.currentTime, src: audio.src, paused: audio.paused, startedAt: (audio as any).__startedAt as number | undefined } : null;
  });

const address = (workId: string) => `/#book/${encodeURIComponent(workId)}`;
const region = (page: Page) => page.getByRole("region", { name: "Book", exact: true });
const files = (page: Page) => region(page).getByRole("list", { name: "Files", exact: true });
const box = async (locator: ReturnType<Page["locator"]>) => (await locator.boundingBox())!;
const clientHeight = (locator: ReturnType<Page["locator"]>) => locator.evaluate((el) => (el as HTMLElement).clientHeight);
const noOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => window.innerWidth));
const settled = (page: Page) => page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"));
const keep = (page: Page) => region(page).getByRole("switch", { name: "Keep on this device", exact: true });

test("a book with both files and a ready reading sync, as the boards draw it, at phone size and on a desktop", async ({ page }) => {
  const book = await importBook(page, unique("Board book"));
  await routeWork(page, book.workId, readySync(book));
  // The boards draw the page without Hardcover: answered as not connected, whatever an earlier spec left on the
  // suite's shared server (a connected Hardcover adds its row to the last group).
  await page.route("**/api/hardcover", async (route) => {
    const real = await (await route.fetch()).json();
    await route.fulfill({ json: { ...real, configured: false } });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(address(book.workId));
  const shown = region(page);
  await expect(shown).toBeVisible();
  // One Title: the book's. The head: the back button named after where it goes, and Favorite.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText([book.title]);
  await expect(shown.getByRole("button", { name: "Back to Library", exact: true })).toBeVisible();
  await expect(shown.getByRole("button", { name: "Favorite", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(shown.getByText("Book page QA", { exact: true })).toBeVisible();
  await expect(shown.getByTestId("book-place")).toHaveText("Not started");
  await expect(shown.getByRole("button", { name: "Listen", exact: true })).toBeEnabled();
  await expect(shown.getByRole("button", { name: "Read", exact: true })).toBeEnabled();
  // The groups in the boards' order: Files, This device; then the group of Hardcover, Mark as finished, Remove.
  await expect(shown.getByRole("heading", { level: 2 })).toHaveText(["Files", "This device"]);
  await expect(files(page).getByRole("listitem")).toHaveText([/^Audiobook/, /^Ebook/, /^Reading sync/]);
  await expect(files(page).getByRole("button", { name: /^Audiobook Book page QA · \d+ min · On server$/ })).toBeVisible();
  await expect(files(page).getByRole("button", { name: /^Ebook EPUB · [\d.]+ (KB|MB) · On server/ })).toBeVisible();
  const sync = files(page).getByRole("listitem").nth(2);
  await expect(sync.getByRole("button", { name: "About Reading sync", exact: true })).toBeVisible();
  // With both files Reading sync opens its page (#540): the name is the link, the info mark a button beside it.
  await expect(sync.getByRole("button", { name: "Reading sync Ready · estimated timings", exact: true })).toBeVisible();
  await expect(keep(page)).toHaveAttribute("aria-checked", "false");
  await expect(shown.getByRole("button", { name: "About Keep on this device", exact: true })).toBeVisible();
  const about = shown.getByRole("button", { name: "Show the whole description", exact: true });
  await expect(about).toHaveAttribute("aria-expanded", "false");
  const more = shown.getByRole("list", { name: "Book", exact: true });
  // Want to read for everyone; the administrator's Match opens the book's catalogue match page (#721), Edit its details (#719).
  await expect(more.getByRole("button")).toHaveText(["Add to Want to read", "Match", "Edit", "Mark as finished", "Remove from library"]);
  // Measures: file rows 64, rows 52, the head's buttons and Listen/Read 44.
  for (const row of await files(page).locator(".part-file-row").all()) expect(await clientHeight(row)).toBe(64);
  expect(await clientHeight(shown.locator(".book-page-keep"))).toBe(64);
  for (const row of await more.locator(".part-row").all()) expect(await clientHeight(row)).toBe(52);
  for (const name of ["Back to Library", "Favorite", "Listen", "Read"]) expect((await box(shown.getByRole("button", { name, exact: true }))).height).toBe(44);
  expect((await box(shown.locator(".book-page-cover"))).width).toBe(96);
  // The description is collapsed to three lines, and expands in place.
  const collapsed = (await box(about)).height;
  expect(collapsed).toBeLessThanOrEqual(3 * 20 + 32 + 1);
  await about.click();
  await expect(about).toHaveAttribute("aria-expanded", "true");
  expect((await box(about)).height).toBeGreaterThan(collapsed);
  await about.click();
  await expect(about).toHaveAttribute("aria-expanded", "false");
  await expect(shown.locator(".book-page-feedback")).toHaveCount(0);
  const tops = await Promise.all([shown.getByTestId("book-place"), shown.getByRole("button", { name: "Listen", exact: true }), about, files(page), keep(page), more].map(async (l) => (await box(l)).y));
  expect([...tops].sort((a, b) => a - b)).toEqual(tops);
  await noOverflow(page);
  await settled(page);
  await page.screenshot({ path: `${OUT}/book-phone.png`, fullPage: true });
  // A reload keeps the address and the page.
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}$`));
  await expect(files(page)).toBeVisible();
  // Desktop: one centred column beside the rail, the same measures.
  await page.setViewportSize({ width: 1440, height: 900 });
  const main = await box(page.locator("main"));
  const column = await box(region(page));
  expect(column.width).toBeLessThanOrEqual(560);
  expect(Math.abs(column.x + column.width / 2 - (main.x + main.width / 2))).toBeLessThanOrEqual(2);
  for (const row of await files(page).locator(".part-file-row").all()) expect(await clientHeight(row)).toBe(64);
  for (const row of await region(page).getByRole("list", { name: "Book", exact: true }).locator(".part-row").all()) expect(await clientHeight(row)).toBe(52);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText([book.title]);
  await noOverflow(page);
  // No explanation left open by the pointer resting on a mark.
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await settled(page);
  await page.screenshot({ path: `${OUT}/book-desktop.png` });
  expect(errors).toEqual([]);
});

test("Listen plays the chosen recording from its place; Read opens the chosen EPUB; the rows open their pages and Back returns", async ({ page }) => {
  const book = await importBook(page, unique("Listen book"));
  await instrument(page);
  // A place in the recording: the place line reads its chapter and the time left, and Listen starts there.
  const saved = await page.request.post("/api/progress", {
    data: { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 61, duration: book.tracks[0].duration, updatedAt: Date.now() },
  });
  expect(saved.ok()).toBe(true);
  await page.goto(address(book.workId));
  await expect(region(page).getByTestId("book-place")).toHaveText(/^Chapter 1 · \d+ min left$/);
  // The Audiobook row opens the Audiobook page, whose back button returns to the book.
  await files(page).getByRole("button", { name: /^Audiobook / }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Audiobook", exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}/audiobook$`));
  await page.getByRole("button", { name: "Back to the book", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}$`));
  // The Ebook row opens the Ebook page.
  await files(page).getByRole("button", { name: /^Ebook / }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Ebook", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Back to the book", exact: true }).click();
  await expect(region(page)).toBeVisible();
  // Read opens the chosen EPUB in Now playing's Read face, without a chooser (the reader on its own is gone, #613).
  await region(page).getByRole("button", { name: "Read", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#read/${encodeURIComponent(book.workId)}$`));
  await expect(page.getByRole("dialog", { name: "Now playing", exact: true })).toBeVisible();
  await expect(page.locator(".now-playing-screen .reader-room")).toHaveAttribute("data-ebook", book.ebookId!);
  await page.goBack();
  await expect(region(page)).toBeVisible();
  // Listen plays the chosen recording from its place and opens the player.
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Now playing" })).toBeVisible();
  await expect.poll(async () => (await audioState(page))?.src ?? "").toContain(book.tracks[0].id);
  // From its place: playback started at 61 s. The position itself runs on while it plays (Firefox plays in real time),
  // so a poll of it can miss 61 and read on to 71 when its time runs out.
  await expect.poll(async () => (await audioState(page))?.startedAt ?? null).not.toBeNull();
  expect(Math.round((await audioState(page))!.startedAt!)).toBe(61);
  // Now playing opens on its Listen face (the face rule's first opening, #593), whose transport pauses it. The old
  // "Pause narration" of the expanded player is gone: a click on it waited out the test's whole time (#593 fix round).
  const listen = page.getByRole("dialog", { name: "Now playing" }).locator(".now-playing-listen");
  await expect(listen).toBeVisible();
  await listen.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await audioState(page))?.paused).toBe(true);
});

test("Listen opens Now playing while the audio is still on its way, and the book plays once it comes", async ({ page }) => {
  const book = await importBook(page, unique("Slow Listen book"));
  await instrument(page);
  // The server's answer to the audio waits: `play` answers only when the sound begins, so nothing showed until then (#839).
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  await page.route((url) => /^\/api\/media\/[^/]+$/.test(url.pathname), async (route) => {
    asked++;
    await held;
    await route.continue().catch(() => {});
  });
  await page.goto(address(book.workId));
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  const nowPlaying = page.getByRole("dialog", { name: "Now playing", exact: true });
  await expect(nowPlaying.locator(".now-playing-listen")).toBeVisible();
  await expect.poll(() => asked).toBeGreaterThan(0);
  expect((await audioState(page))!.startedAt).toBeUndefined();
  // Opening it did not make the book ready in place of playing it: the sound comes with the answer.
  answer();
  await expect.poll(async () => (await audioState(page))?.startedAt ?? null).not.toBeNull();
  await nowPlaying.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await audioState(page))?.paused).toBe(true);
});

test("Listen pressed again while the audio is on its way leaves the book loading, and it plays", async ({ page }) => {
  const book = await importBook(page, unique("Listen twice book"));
  await instrument(page);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  await page.route((url) => /^\/api\/media\/[^/]+$/.test(url.pathname), async (route) => {
    asked++;
    await held;
    await route.continue().catch(() => {});
  });
  await page.goto(address(book.workId));
  const nowPlaying = page.getByRole("dialog", { name: "Now playing", exact: true });
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  await expect(nowPlaying.locator(".now-playing-listen")).toBeVisible();
  await expect.poll(() => asked).toBeGreaterThan(0);
  expect((await audioState(page))!.paused).toBe(false);
  await page.goBack();
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  await expect(nowPlaying.locator(".now-playing-listen")).toBeVisible();
  // It paused the book here before (#1079).
  expect((await audioState(page))!.paused).toBe(false);
  answer();
  await expect.poll(async () => (await audioState(page))?.startedAt ?? null).not.toBeNull();
  expect((await audioState(page))!.paused).toBe(false);
  await nowPlaying.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(async () => (await audioState(page))?.paused).toBe(true);
  // Listen on the paused book plays it on.
  await page.goBack();
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  await expect.poll(async () => (await audioState(page))?.paused).toBe(false);
});

for (const paused of [false, true])
  test(`Listen on the ${paused ? "paused" : "playing"} book, pressed while another book is on its way, wins`, async ({ page }) => {
    const first = await importBook(page, unique("Pressed last"));
    const second = await importBook(page, unique("Pressed before"));
    await instrument(page);
    // The wait for the second book's sources: where its load is when the first book is asked for again.
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    let waiting = 0;
    await page.route((url) => url.pathname === `/api/recordings/${encodeURIComponent(second.recordingId)}/sources`, async (route) => {
      waiting++;
      await held;
      await route.continue().catch(() => {});
    });
    const nowPlaying = page.getByRole("dialog", { name: "Now playing", exact: true });
    const listen = region(page).getByRole("button", { name: "Listen", exact: true });
    await page.goto(address(first.workId));
    await listen.click();
    await expect.poll(async () => (await audioState(page))?.startedAt ?? null).not.toBeNull();
    if (paused) {
      await nowPlaying.getByRole("button", { name: "Pause", exact: true }).click();
      await expect.poll(async () => (await audioState(page))?.paused).toBe(true);
    }
    await page.goBack();
    await page.goto(address(second.workId));
    await listen.click();
    await expect.poll(() => waiting).toBeGreaterThan(0);
    await page.goto(address(first.workId));
    await expect(region(page).getByRole("heading", { name: first.title, exact: true })).toBeVisible();
    await listen.click();
    await expect(nowPlaying.getByRole("heading", { name: first.title, exact: true })).toBeVisible();
    const answered = page.waitForResponse((response) => response.url().endsWith(`${encodeURIComponent(second.recordingId)}/sources`));
    answer();
    await (await answered).finished();
    // The second book's load would take the player as soon as it has its answer.
    await page.waitForTimeout(1_500);
    await expect(nowPlaying.getByRole("heading", { name: first.title, exact: true })).toBeVisible();
    await expect.poll(async () => (await audioState(page))?.paused).toBe(false);
    expect((await audioState(page))!.src).toContain(encodeURIComponent(first.tracks[0].id));
  });

test("Listen after the audio failed asks for it again", async ({ page }) => {
  const book = await importBook(page, unique("Failed Listen book"));
  await instrument(page);
  let refuse = true;
  await page.route((url) => /^\/api\/media\/[^/]+$/.test(url.pathname), (route) => (refuse ? route.fulfill({ status: 502, body: "" }) : route.continue()));
  await page.goto(address(book.workId));
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  const nowPlaying = page.getByRole("dialog", { name: "Now playing", exact: true });
  await expect(nowPlaying.getByRole("alert")).toBeVisible();
  refuse = false;
  await page.goBack();
  await region(page).getByRole("button", { name: "Listen", exact: true }).click();
  await expect.poll(async () => (await audioState(page))?.startedAt ?? null).not.toBeNull();
  await expect(nowPlaying.getByRole("alert")).toHaveCount(0);
});

for (const other of [false, true])
  test(`Listen on a book whose device copy is incomplete says so in Now playing, with ${other ? "another" : "no"} book in the player`, async ({ page }) => {
    const book = await importBook(page, unique("Incomplete copy"));
    await instrument(page);
    const nowPlaying = page.getByRole("dialog", { name: "Now playing", exact: true });
    if (other) {
      const first = await importBook(page, unique("Playing before"));
      await page.goto(address(first.workId));
      await region(page).getByRole("button", { name: "Listen", exact: true }).click();
      await expect.poll(async () => (await audioState(page))?.startedAt ?? null).not.toBeNull();
      await page.goBack();
    }
    await page.goto(address(book.workId));
    await expect(region(page).getByRole("button", { name: "Listen", exact: true })).toBeEnabled();
    // Plays from is Device copy, and the copy has lost its stored sections.
    await page.evaluate(
      ({ recordingId, trackId }) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("sonder");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction(["preferences", "downloads"], "readwrite");
            tx.objectStore("preferences").put({ key: `playback-source:${recordingId}`, value: "device" });
            tx.objectStore("downloads").put({ trackId, recordingId, storage: "chunks", size: 5_124_992, mime: "audio/mpeg", completedAt: 1 });
            tx.oncomplete = () => { open.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
          };
        }),
      { recordingId: book.recordingId, trackId: book.tracks[0].id },
    );
    await region(page).getByRole("button", { name: "Listen", exact: true }).click();
    await expect(nowPlaying.getByRole("heading", { name: book.title, exact: true })).toBeVisible();
    // With nothing in the player, Now playing then makes the book ready itself, and the first look has already dropped
    // the record of the incomplete copy: the reason then reads that the copy is missing.
    await expect(nowPlaying.getByRole("alert")).toHaveText(other ? /^This device copy is incomplete\./ : /^This device copy is (incomplete\.|missing or marked faulty\.)/);
  });

test("a book whose audiobook is downloading: the download's line and bar, Get for the ebook, Needs an ebook", async ({ page }) => {
  const book = await importBook(page, unique("Getting book"), false);
  await routeWork(page, book.workId, (work) => ({
    ...work,
    recordings: [],
    chosenRecordingId: null,
    mediaState: { state: "queued", holdReason: null, acquisition: { id: "acq-getting", status: "downloading", progress: 0.43, error: null } },
  }));
  await page.goto(address(book.workId));
  const shown = region(page);
  await expect(shown.getByTestId("book-place")).toHaveText("Not started");
  await expect(shown.getByRole("button", { name: "Listen", exact: true })).toBeDisabled();
  await expect(shown.getByRole("button", { name: "Read", exact: true })).toBeDisabled();
  const audiobook = files(page).getByRole("button", { name: "Audiobook Downloading to server · 43%", exact: true });
  await expect(audiobook).toBeVisible();
  await expect(audiobook.locator(".part-progress")).toBeVisible();
  await expect(files(page).getByRole("listitem").nth(1)).toHaveAccessibleName("Ebook Not added");
  await expect(files(page).getByRole("button", { name: "Get an ebook", exact: true })).toBeVisible();
  await expect(files(page).getByRole("listitem").nth(2)).toHaveAccessibleName("Reading sync Needs an ebook");
  // This device shows for every book in the library (#550), with nothing to save yet.
  await expect(shown.getByRole("heading", { name: "This device" })).toHaveCount(1);
  for (const row of await files(page).locator(".part-file-row").all()) expect(await clientHeight(row)).toBe(64);
  await noOverflow(page);
  await settled(page);
  await page.screenshot({ path: `${OUT}/book-getting-phone.png`, fullPage: true });
  // The moving row opens Activity.
  await audiobook.click();
  await expect(page).toHaveURL(/#activity$/);
});

test("the series line opens the series; Mark as finished and back", async ({ page }) => {
  const book = await importBook(page, unique("Series book"), false);
  // AudiobookDB's text id and its own label (#721 part b).
  await routeWork(page, book.workId, (work) => ({ ...work, series: [{ id: "bk-culture", name: "The Culture", position: 8, positionLabel: "8", saved: false }] }));
  // A series that is not saved (#564): its page, from AudiobookDB's answer (`GET /api/discover/series/<id>`), with
  // Save series; Back returns to the book.
  await page.route(/\/api\/discover\/series\/bk-culture(\?.*)?$/, (route) =>
    route.fulfill({ json: { id: "bk-culture", name: "The Culture", author: "Iain M. Banks", count: 1, works: [
      { id: "bk-windward", title: "Look to Windward", position: 8, positionLabel: "8", language: "en", cover: null, workId: null, owned: false, unreleased: false, needsAdmin: false, selected: true },
    ] } }));
  await page.goto(address(book.workId));
  const shown = region(page);
  await shown.getByRole("button", { name: "The Culture · Book 8", exact: true }).click();
  await expect(page).toHaveURL(/#series\/bk-culture$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const series = page.getByRole("region", { name: "Series", exact: true });
  await expect(series.getByRole("button", { name: "Save series", exact: true })).toBeVisible();
  await series.getByRole("button", { name: "Back to the book", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}$`));
  const marks: unknown[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith(`/api/works/${encodeURIComponent(book.workId)}/completion`)) marks.push(request.postDataJSON());
  });
  await shown.getByRole("button", { name: "Mark as finished", exact: true }).click();
  await expect(shown.getByRole("button", { name: "Mark as not finished", exact: true })).toBeVisible();
  await expect(shown.getByTestId("book-place")).toHaveText("Finished");
  expect((await (await page.request.get(`/api/works/${encodeURIComponent(book.workId)}`)).json()).finished).toBe(true);
  await shown.getByRole("button", { name: "Mark as not finished", exact: true }).click();
  await expect(shown.getByRole("button", { name: "Mark as finished", exact: true })).toBeVisible();
  await expect(shown.getByTestId("book-place")).toHaveText("Not started");
  expect(marks).toEqual([{ status: "finished" }, { status: "unread" }]);
});

test("Remove from library asks once; Cancel sends nothing; Remove sends the work's DELETE and the book stays gone", async ({ page }) => {
  const book = await importBook(page, unique("Removed book"), false);
  // A place in the recording, which Remove from library keeps.
  const place = { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 44, duration: book.tracks[0].duration, updatedAt: Date.now() };
  expect((await page.request.post("/api/progress", { data: place })).ok()).toBe(true);
  const sent: Request[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/library") && request.method() !== "GET") sent.push(request);
  });
  await page.goto("/#library");
  await page.getByRole("button", { name: `About ${book.title}`, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}$`));
  const shown = region(page);
  await shown.getByRole("button", { name: "Remove from library", exact: true }).click();
  const confirm = shown.getByRole("group", { name: "Remove from library?", exact: true });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toEqual([]);
  await shown.getByRole("button", { name: "Remove from library", exact: true }).click();
  await confirm.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page).toHaveURL(/#library$/);
  await expect(page.locator(".toast")).toContainText("Removed from your library");
  expect(sent.map((request) => `${request.method()} ${new URL(request.url()).pathname}`)).toEqual([`DELETE /api/works/${encodeURIComponent(book.workId)}/library`]);
  expect(sent[0].postData()).toBeNull();
  expect(await sent[0].headerValue("content-type")).toBeNull();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Library", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: `About ${book.title}`, exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`/api/works/${encodeURIComponent(book.workId)}`)).json()).inLibrary).toBe(false);
  // The recording keeps its own place: added back, the work has it as it was.
  expect((await page.request.put(`/api/works/${encodeURIComponent(book.workId)}/library`)).ok()).toBe(true);
  const back = await (await page.request.get(`/api/works/${encodeURIComponent(book.workId)}`)).json();
  expect(back.recordings.map((r: any) => [r.recordingId, r.progress?.position])).toEqual([[book.recordingId, 44]]);
});

test("the heart and the Favorites chip agree", async ({ page }) => {
  const book = await importBook(page, unique("Favorite book"), false);
  await page.goto(address(book.workId));
  const heart = region(page).getByRole("button", { name: "Favorite", exact: true });
  await heart.click();
  await expect(heart).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Back to Library", exact: true }).click();
  await expect(page).toHaveURL(/#library$/);
  // The Favorites chip (#577: favourites by work).
  await page.getByRole("group", { name: "Filter your library", exact: true }).getByRole("button", { name: "Favorites", exact: true }).click();
  await expect(page.getByRole("button", { name: `About ${book.title}`, exact: true })).toBeVisible();
  await page.getByRole("button", { name: `About ${book.title}`, exact: true }).click();
  await expect(heart).toHaveAttribute("aria-pressed", "true");
  await heart.click();
  await expect(heart).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Back to Library", exact: true }).click();
  await expect(page.getByRole("button", { name: `About ${book.title}`, exact: true })).toHaveCount(0);
});

test("the This device switch: on saves the recording and the EPUB", async ({ page }) => {
  skipWithoutBlobStore();
  const book = await importBook(page, unique("Kept book"));
  await page.goto(address(book.workId));
  await expect(keep(page)).toHaveAttribute("aria-checked", "false");
  await keep(page).click();
  await expect(keep(page)).toHaveAttribute("aria-checked", "true");
  await expect(region(page).locator("#book-keep-line")).toHaveText(/^Audiobook and ebook · [\d.]+ (KB|MB)$/, { timeout: 30_000 });
  const files = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const request = indexedDB.open("sonder");
        request.onsuccess = () => {
          const count = request.result.transaction("downloads").objectStore("downloads").count();
          count.onsuccess = () => resolve(count.result);
        };
      }),
  );
  expect(files).toBeGreaterThanOrEqual(1);
  await settled(page);
  await page.screenshot({ path: `${OUT}/book-kept-phone.png`, fullPage: true });
});

test("the This device switch: off asks with the size and keeps the place", async ({ page }) => {
  skipWithoutBlobStore();
  const book = await importBook(page, unique("Unkept book"));
  const place = { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 33, duration: book.tracks[0].duration, updatedAt: Date.now() };
  expect((await page.request.post("/api/progress", { data: place })).ok()).toBe(true);
  await page.goto(address(book.workId));
  await keep(page).click();
  await expect(region(page).locator("#book-keep-line")).toHaveText(/^Audiobook and ebook · [\d.]+ (KB|MB)$/, { timeout: 30_000 });
  await keep(page).click();
  // Off asks in place under the row (#553, board KeepOff.dc.html).
  const ask = region(page).getByRole("group", { name: "Turn off Keep on this device", exact: true });
  await expect(ask).toBeVisible();
  await expect(ask).toContainText(/^Remove [\d.]+ (KB|MB) from this device\? Your place, bookmarks and library entry stay\./);
  // Closing it changes nothing.
  await ask.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(keep(page)).toHaveAttribute("aria-checked", "true");
  await keep(page).click();
  await ask.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(keep(page)).toHaveAttribute("aria-checked", "false");
  await expect(region(page).locator("#book-keep-line")).toHaveCount(0);
  // The place stays, on the server and on the page.
  const after = (await (await page.request.get(`/api/works/${encodeURIComponent(book.workId)}`)).json()).recordings[0].progress;
  expect(after.position).toBe(33);
  await expect(region(page).getByTestId("book-place")).toHaveText(/^Chapter 1 · /);
});

test("without a connection a Library book opens from the stored work, with this device's newer place", async ({ page }) => {
  const book = await importBook(page, unique("Offline book"), false);
  await page.goto("/#library");
  // The stored library by work holds the book once the Library has read it.
  await expect(page.getByRole("button", { name: `About ${book.title}`, exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        (workId) =>
          new Promise<boolean>((resolve) => {
            const request = indexedDB.open("sonder");
            request.onsuccess = () => {
              const db = request.result;
              if (!db.objectStoreNames.contains("works")) return resolve(false);
              const read = db.transaction("works").objectStore("works").get(workId);
              read.onsuccess = () => resolve(!!read.result);
            };
          }),
        book.workId,
      ),
    )
    .toBe(true);
  // A newer place saved on this device than the server has (none): 2 min into the recording.
  await page.evaluate(
    (place) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open("sonder");
        request.onsuccess = () => {
          const tx = request.result.transaction("progress", "readwrite");
          tx.objectStore("progress").put(place);
          tx.oncomplete = () => resolve();
        };
      }),
    { recordingId: book.recordingId, trackId: book.tracks[0].id, position: 120, duration: book.tracks[0].duration, updatedAt: Date.now() + 60_000 },
  );
  // No connection: every request to the server fails, the app itself is still served.
  await page.route("**/api/**", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await page.getByRole("button", { name: `About ${book.title}`, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#book/${encodeURIComponent(book.workId)}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText([book.title]);
  await expect(region(page).getByTestId("book-place")).toHaveText(/^Chapter 1 · \d+ min left$/);
  await expect(files(page).getByRole("button", { name: /^Audiobook / })).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("Back: from the Library to the page and back; a link straight to the page; a reload", async ({ page }) => {
  const book = await importBook(page, unique("Back book"), false);
  await page.goto("/#library");
  await page.getByRole("button", { name: `About ${book.title}`, exact: true }).click();
  await expect(region(page)).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#library$/);
  await expect(region(page)).toHaveCount(0);
  await page.goForward();
  await expect(region(page)).toBeVisible();
  await region(page).getByRole("button", { name: "Back to Library", exact: true }).click();
  await expect(page).toHaveURL(/#library$/);
  // A link straight to the page: its back button goes to the Library, its parent.
  await page.goto("about:blank");
  await page.goto(address(book.workId));
  await expect(region(page)).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText([book.title]);
  await region(page).getByRole("button", { name: "Back to Library", exact: true }).click();
  await expect(page).toHaveURL(/#library$/);
  await expect(page.getByRole("button", { name: `About ${book.title}`, exact: true })).toBeVisible();
});

for (const kind of ["book", "series"] as const)
  test(`a reload while the ${kind} is still being asked for opens it again, not the Library`, async ({ page }) => {
    const book = await importBook(page, unique("Reloaded book"), false);
    const at = kind === "book" ? address(book.workId) : "/#series/reloaded-series";
    const asks = kind === "book" ? `/api/works/${encodeURIComponent(book.workId)}` : "/api/series";
    // The library read does not bring the book, and the page's request is open at each reload. Firefox tells the page
    // that is going of the cancelled request, and the page took that for a lost connection (#1102).
    await page.route((url) => url.pathname === "/api/library", (route) => route.fulfill({ json: [] }));
    let asked = 0;
    await page.route((url) => url.pathname === asks, () => void asked++);
    // The addresses the pages write, also the one that is going.
    const written: string[] = [];
    await page.exposeBinding("__written", (_source, url: string) => void written.push(url));
    await page.addInitScript(() => {
      const replace = history.replaceState;
      history.replaceState = function (this: History, ...args: Parameters<History["replaceState"]>) {
        if (args[2]) (window as any).__written(String(args[2]));
        return replace.apply(this, args);
      };
    });
    await page.goto(at);
    for (let reload = 0; reload < 4; reload++) {
      await expect.poll(() => asked).toBeGreaterThan(0);
      asked = 0;
      await page.reload();
      await expect.poll(() => asked).toBeGreaterThan(0);
      expect(new URL(page.url()).hash).toBe(at.slice(1));
    }
    expect(written.filter((url) => url.endsWith("#library"))).toEqual([]);
    // Without a connection, and with nothing reloading, the page shows the Library as before.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.route("**/api/**", (route) => route.abort("internetdisconnected"));
    await page.goto("about:blank");
    await page.goto(at);
    await expect(page).toHaveURL(/#library$/);
  });

test("every row, switch and button has a role and a name; Get for the missing ebook opens its sheet", async ({ page }) => {
  const book = await importBook(page, unique("Named book"), false);
  await page.goto(address(book.workId));
  await expect(files(page)).toBeVisible();
  const unnamed = await region(page).evaluate((root) =>
    [...root.querySelectorAll("button, a, [role=switch], li")]
      .filter((el) => !(el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || (el.textContent ?? "").trim()))
      .map((el) => el.outerHTML.slice(0, 80)),
  );
  expect(unnamed).toEqual([]);
  // Get for the missing ebook (every account's since #966).
  await expect(files(page).getByRole("button", { name: "Get an ebook", exact: true })).toBeVisible();
  await files(page).getByRole("button", { name: "Get an ebook", exact: true }).click();
  // The Get ebook sheet for the book (#604).
  await expect(page).toHaveURL(new RegExp(`#book/${book.workId}/get/ebook$`));
});
