// The books and the band of the specs of the reading view in scroll mode (prepared-view, prepared-view-failures).
import { expect, type Page, type Request, type test as base } from "@playwright/test";
import { readFileSync } from "node:fs";
import { longBookFixture } from "../long-book-fixture";

const imported: string[] = [];
/** Scroll mode for each test (pages mode has its own spec, prepared-pages.spec.ts), and the library and the setting as they were after it. */
export function installScrollMode(test: Pick<typeof base, "beforeEach" | "afterEach">) {
  let appearance: any = null;
  test.beforeEach(async ({ page }) => {
    appearance = await (await page.request.get("/api/appearance")).json();
    expect((await page.request.put("/api/appearance", { data: { ...appearance, reader: { ...appearance.reader, mode: "scroll" } } })).ok()).toBe(true);
  });
  test.afterEach(async ({ page }) => {
    if (appearance) await page.request.put("/api/appearance", { data: appearance });
  });
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "wait" });
    for (const id of imported.splice(0)) expect((await page.request.delete(`/api/library/${id}`)).ok()).toBe(true);
  });
}

export type Opened = { book: any; ebook: string; sentences: any; map: any };
/** A recording with an EPUB and, with `pairings`, a reading sync map of it. */
export async function bookWith(page: Page, title: string, epub: Buffer, pairings?: (sentences: any, book: any) => object[]): Promise<Opened> {
  const response = await page.request.post("/api/import", { multipart: { title, author: "Reader QA", file0: { name: "Narration.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(response.ok()).toBe(true);
  const id = (await response.json()).id;
  imported.push(id);
  const book = (await (await page.request.get("/api/books")).json()).find((entry: any) => entry.id === id);
  const uploaded = await page.request.post(`/api/ebooks/import?workId=${book.workId}`, { multipart: { file: { name: "Book.epub", mimeType: "application/epub+zip", buffer: epub } } });
  expect(uploaded.ok()).toBe(true);
  const ebook = (await uploaded.json()).id;
  const sentences = await (await page.request.get(`/api/reader/${ebook}`)).json();
  let map: any = null;
  if (pairings) {
    const wanted = pairings(sentences, book);
    expect((await page.request.post("/api/alignments", { data: { ebookId: ebook, recordingId: book.recordingId, pairings: wanted } })).ok()).toBe(true);
    await expect.poll(async () => (await (await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs[0]?.sectionsDone.length, { timeout: 30000 }).toBe(wanted.length);
    const jobs = (await (await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
    map = await (await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
  }
  return { book, ebook, sentences, map };
}
// The long book of #428: 30 chapters of 600 sentences and one narration file whose map covers the first 150
// sentences of chapter 1 (0–300 s) and the first 150 of chapter 30 (320–620 s).
export const longBook = async (page: Page, title: string) =>
  bookWith(page, title, await longBookFixture({ chapters: 30, sentences: 600, title }), (sentences, book) => [
    { section: sentences.sections[0].index, trackId: book.tracks[0].id, start: 0, duration: 300 },
    { section: sentences.sections.at(-1).index, trackId: book.tracks[0].id, start: 320, duration: 300 },
  ]);
/** The player's saved place for the recording, so the reader opens following that sentence. */
export async function narrateAt(page: Page, book: any, position: number) {
  const books = await (await page.request.get("/api/books")).json();
  const previous = books.find((entry: any) => entry.recordingId === book.recordingId)?.progress?.updatedAt || 0;
  expect((await page.request.post("/api/progress", { data: { recordingId: book.recordingId, trackId: book.tracks[0].id, position, duration: book.tracks[0].duration, updatedAt: Math.max(Date.now(), previous + 1) } })).ok()).toBe(true);
}
export const band = (page: Page) => page.locator(".reader-room .reader-viewport");
export const pathOf = (request: Request) => new URL(request.url()).pathname;
/** What a part of the page's requests asked the server for, by path. */
export function counted(page: Page) {
  const paths: string[] = [];
  page.on("request", (request) => paths.push(pathOf(request)));
  return {
    paths,
    of: (pattern: RegExp) => paths.filter((path) => pattern.test(path)),
  };
}

export const toEnd = (page: Page) => band(page).locator(".prepared-scroll").evaluate((scroller) => scroller.scrollTo(0, scroller.scrollHeight));
