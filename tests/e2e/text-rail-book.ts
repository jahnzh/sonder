// The long book, the rail and the thumb of the text position rail's specs (text-rail, text-rail-modes).
import { expect, type Page, type test as base } from "@playwright/test";
import { readFileSync } from "node:fs";
import { longBookFixture } from "../long-book-fixture";
import { READER_WAIT_MS } from "./timing";
import { gotoRead } from "./read-face";

const imported: string[] = [];
/** The reader's appearance before the test: each test chooses its reading mode, and the server's is put back after. */
let appearance: any = null;
export async function reader(page: Page, patch: object) {
  const now = await (await page.request.get("/api/appearance")).json();
  expect((await page.request.put("/api/appearance", { data: { ...now, reader: { ...now.reader, ...patch } } })).ok()).toBe(true);
}
/** Scroll mode for each test, and the library and the appearance as they were after it. */
export function installRail(test: Pick<typeof base, "beforeEach" | "afterEach">) {
  test.beforeEach(async ({ page }) => {
    appearance = await (await page.request.get("/api/appearance")).json();
    await reader(page, { mode: "scroll" });
  });
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "wait" });
    if (appearance) await page.request.put("/api/appearance", { data: appearance });
    for (const id of imported.splice(0)) expect((await page.request.delete(`/api/library/${id}`)).ok()).toBe(true);
  });
}

export type Manifest = { sentences: number; parts: { index: number; ordinal: number; ranges: { section: number; first: string; count: number }[] }[] };
/** The long book of #428 (30 chapters of 600 sentences), its narration mapped over chapter 1's first 150 sentences. */
export async function longBook(page: Page, title: string) {
  const response = await page.request.post("/api/import", { multipart: { title, author: "Rail QA", file0: { name: "Narration.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id;
  imported.push(id);
  const book = (await (await page.request.get("/api/books")).json()).find((entry: any) => entry.id === id);
  const uploaded = await page.request.post(`/api/ebooks/import?workId=${book.workId}`, { multipart: { file: { name: "Book.epub", mimeType: "application/epub+zip", buffer: await longBookFixture({ chapters: 30, sentences: 600, title }) } } });
  expect(uploaded.ok()).toBe(true);
  const ebook = (await uploaded.json()).id as string;
  const sentences = await (await page.request.get(`/api/reader/${ebook}`)).json();
  const wanted = [{ section: sentences.sections[0].index, trackId: book.tracks[0].id, start: 0, duration: 300 }];
  expect((await page.request.post("/api/alignments", { data: { ebookId: ebook, recordingId: book.recordingId, pairings: wanted } })).ok()).toBe(true);
  await expect.poll(async () => (await (await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs[0]?.sectionsDone.length, { timeout: 30000 }).toBe(1);
  const jobs = (await (await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
  const map = await (await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
  const manifest = (await (await page.request.get(`/api/reader/${ebook}/prepared`)).json()) as Manifest;
  return { book, ebook, map, manifest };
}
/** The player's saved place, so the reader opens following the sentence narrated there. */
export async function narrateAt(page: Page, book: any, position: number) {
  expect((await page.request.post("/api/progress", { data: { recordingId: book.recordingId, trackId: book.tracks[0].id, position, duration: book.tracks[0].duration, updatedAt: Date.now() } })).ok()).toBe(true);
}
/** A sentence's place in the book, 0 to 1, from the manifest (the rail's measure). */
export function placeOf(manifest: Manifest, id: string) {
  const [section, number] = id.split(":").map(Number) as [number, number];
  for (const part of manifest.parts) {
    let ordinal = part.ordinal;
    for (const range of part.ranges) {
      const first = Number(range.first.split(":")[1]);
      if (range.section === section && number >= first && number < first + range.count) return (ordinal + number - first) / (manifest.sentences - 1);
      ordinal += range.count;
    }
  }
  throw new Error(`no sentence ${id}`);
}
export const room = (page: Page) => page.locator(".reader-room");
export const band = (page: Page) => room(page).locator(".reader-viewport");
export const rail = (page: Page) => band(page).locator(".text-rail");
export const railPlace = async (page: Page) => Number(await rail(page).getAttribute("data-place"));
/** The first sentence in view, as the view decides it: the first with a line below the band's top. */
export const firstInView = (page: Page) =>
  band(page).evaluate((host) => {
    const top = host.querySelector(".prepared-scroll")!.getBoundingClientRect().top + 1;
    for (const span of host.querySelectorAll<HTMLElement>("[data-s]")) {
      const rects = [...span.getClientRects()].filter((rect) => rect.height > 0);
      if (rects.length && rects.at(-1)!.bottom > top) return span.getAttribute("data-s")!;
    }
    return null;
  });
/** Where the thumb is drawn, and the rail's column, in the window. */
export async function thumbAt(page: Page) {
  const thumb = (await rail(page).locator(".text-rail-thumb").boundingBox())!;
  const column = (await rail(page).boundingBox())!;
  return { x: thumb.x + thumb.width / 2, y: thumb.y + thumb.height / 2, column };
}
/** Every write of a listening position the page makes. */
export function progressWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && /\/api\/progress/.test(new URL(request.url()).pathname)) writes.push(request.url());
  });
  return writes;
}
/** A finger this far to the left of the rail's centre line is pulled away: nothing is zoomed, the rail is the whole book. */
export const AWAY = 110;
export const audioState = (page: Page) => page.evaluate(() => [...document.querySelectorAll("audio")].map((audio) => ({ time: Math.round(audio.currentTime * 10) / 10, paused: audio.paused, src: audio.currentSrc })));
/**
 * Opens the book following the narration at its 20th mapped sentence, with the rail drawn. `settle` false returns
 * at once, inside the moment after the opening's own displays.
 */
export async function openFollowing(page: Page, title: string, settle = true) {
  const opened = await longBook(page, title);
  const first = opened.map.intervals.slice().sort((a: any, b: any) => a.start - b.start);
  await narrateAt(page, opened.book, first[20].start + 0.5);
  await gotoRead(page, opened.ebook);
  await expect(room(page)).toHaveAttribute("data-current-passage", first[20].paragraphId, { timeout: READER_WAIT_MS.followHighlight });
  await expect(rail(page)).toBeVisible();
  await expect(rail(page).locator(".text-rail-thumb")).toHaveAttribute("data-tone", "accent");
  // The opening's own displays settle first: a move by hand inside them is not the reader's (the following module).
  if (settle) await page.waitForTimeout(1500);
  return { ...opened, narrated: first[20].paragraphId as string };
}
/** A touch moved through points on the page: real touch input through CDP in Chromium, pointer events in Firefox. */
export async function touchDrag(page: Page, browserName: string, points: { x: number; y: number }[], pauseMs = 30) {
  if (browserName === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    const at = (point: { x: number; y: number }) => [{ x: point.x, y: point.y, id: 1 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(points[0]!) });
    for (const point of points.slice(1)) {
      await page.waitForTimeout(pauseMs);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(point) });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    return;
  }
  // Firefox's and WebKit's drivers have no held touch: the pointer events a touch makes, sent to the element under the finger.
  await page.evaluate(async ({ points, pauseMs }) => {
    const target = document.elementFromPoint(points[0]!.x, points[0]!.y)!;
    const send = (type: string, point: { x: number; y: number }) =>
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" ? 0 : 1, clientX: point.x, clientY: point.y }));
    send("pointerdown", points[0]!);
    for (const point of points.slice(1)) {
      await new Promise((done) => setTimeout(done, pauseMs));
      send("pointermove", point);
    }
    send("pointerup", points.at(-1)!);
  }, { points, pauseMs });
}
