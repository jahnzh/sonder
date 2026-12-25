// @projects firefox, mobile-iphone-slice13, webkit-iphone-now-playing
// Discover finds books (#575, spec #572 "Discover"; boards Discover.dc.html, DiscoverResults.dc.html,
// DiscoverNothing.dc.html, DiscoverSeries.dc.html), at 390 by 844 and at desktop width: the start list; "banks" with the
// server's group, then AudiobookDB's and Open Library's (#721 part c2), a book on the server listed once and the
// credit; a result opening its Book page and Back restoring the query and the results; Add to library on an Open
// Library book; nothing found; a failed AudiobookDB search with its reason beside the other groups (a routed answer);
// no AudiobookDB key; Hardcover not connected (neither search needs it); the recording row for someone who is
// not the administrator too (#966); the series search with two equal names, the chosen one opening; the plus focusing the field.
// AudiobookDB and Open Library answer from their recorded answers (tests/audiobookdb-fixture.ts), AudiobookDB's series
// from tests/series-browser-fixture.ts.
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { noOverflow } from "./overflow";
import { connectAudiobookDb, unsaveSeries } from "./series-save";

test.use({ serviceWorkers: "block" });

const OUT = "OUT";
mkdirSync(OUT, { recursive: true });
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };

type WorkResult = { workId: string; title: string; author: string; inLibrary: boolean; hasAudiobook: boolean; hasEbook: boolean };

const discover = (page: Page) => page.getByRole("region", { name: "Discover", exact: true });
const field = (page: Page, name = "Search for a book") => discover(page).getByRole("searchbox", { name, exact: true });
const group = (page: Page, caption: string) => discover(page).getByRole("list", { name: caption, exact: true });
/** Each browse button by its title and line, excluding the separate Want to read and Choose books actions. */
const ROW = "li > button:not(.part-button), .discover-row-open";
const rowsOf = (page: Page, caption: string) => group(page, caption).locator(ROW);
/** The rows of the book: a row's button lies under the author's link and has its name from the texts beside it. */
const rowOf = (page: Page, caption: string, title: string) => group(page, caption).getByRole("listitem").filter({ hasText: title }).locator(ROW.replace("li > ", ":scope > "));
/** The group has this one row. */
async function onlyRow(rows: ReturnType<typeof rowsOf>, name: string) {
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAccessibleName(name);
}
async function banksAudiobooks(rows: ReturnType<typeof rowsOf>) {
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toHaveAccessibleName("Excession Iain M. Banks · 1996");
  await expect(rows.nth(1)).toHaveAccessibleName("Die Wespenfabrik Iain Banks · 2011");
}
const recordingRow = (page: Page) => discover(page).getByRole("button", { name: /^Search for a recording/ });

async function search(page: Page, words: string, name?: string) {
  await field(page, name).fill(words);
  await field(page, name).press("Enter");
}
/** The providers' cover addresses stay off the network: the browser gets an empty answer for them. */
async function noCovers(page: Page) {
  for (const host of ["https://images.audiobookdb.org/**", "https://covers.openlibrary.org/**"])
    await page.route(host, (route) => route.fulfill({ status: 404, body: "" }));
}
const AUDIOBOOKDB_KEY_BEFORE = { configured: false };

// Matter on the server (a work with no catalogue link) and in the administrator's library; The Wasp Factory on the
// server outside it. Both made once per suite server; Matter leaves the library again at the end.
let matterWorkId = "";
test.beforeAll(async ({ request }) => {
  const settings = await (await request.get("/api/settings")).json();
  // AudiobookDB is searched with the server's key: one saved in Settings here (the fixture answers it).
  AUDIOBOOKDB_KEY_BEFORE.configured = !!settings.audiobookdbConfigured;
  if (!AUDIOBOOKDB_KEY_BEFORE.configured) expect((await request.patch("/api/settings", { data: { audiobookdb: "browser-key" } })).ok()).toBe(true);
  expect((await request.post("/api/__fixture/library-book", { data: { title: "Matter", author: "Iain M. Banks" } })).ok()).toBe(true);
  const matter = ((await (await request.get("/api/works?q=matter%20banks")).json()) as { works: WorkResult[] }).works;
  matterWorkId = matter.find((work) => work.title === "Matter")!.workId;
  // A PUT of a work already in the library changes nothing; one left out by an earlier run joins it again.
  expect((await request.put(`/api/works/${encodeURIComponent(matterWorkId)}/library`)).ok()).toBe(true);
  const wasp = ((await (await request.get("/api/works?q=wasp%20factory")).json()) as { works: WorkResult[] }).works;
  if (!wasp.length) {
    const made = await request.post("/api/import", {
      multipart: { title: "The Wasp Factory", author: "Iain Banks", file: { name: "Chapter.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
    });
    expect(made.ok()).toBe(true);
    const id = (await made.json()).id as string;
    const book = ((await (await request.get("/api/books")).json()) as { id: string; workId: string }[]).find((b) => b.id === id)!;
    expect((await request.delete(`/api/works/${encodeURIComponent(book.workId)}/library`)).ok()).toBe(true);
  }
});
test.afterAll(async ({ request }) => {
  await request.delete(`/api/works/${encodeURIComponent(matterWorkId)}/library`);
  if (!AUDIOBOOKDB_KEY_BEFORE.configured) await request.patch("/api/settings", { data: { audiobookdb: "" } });
});
test.beforeEach(async ({ page }) => {
  await page.setViewportSize(PHONE);
  await noCovers(page);
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("before a search: the head and the server's books outside the library, at 390 by 844 and on a desktop", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const start = ((await (await page.request.get("/api/works")).json()) as { works: WorkResult[] }).works;
  await page.goto("/#discover");
  await expect(discover(page).getByRole("heading", { level: 1 })).toHaveText("Discover");
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  await expect(field(page)).toHaveAttribute("placeholder", "Title, author or series");
  const segments = discover(page).getByRole("radiogroup", { name: "Search for", exact: true }).getByRole("radio");
  await expect(segments).toHaveText(["Books", "Series"]);
  await expect(segments.first()).toHaveAttribute("aria-checked", "true");
  // No source buttons, no Classics grid or genre chips, no ebook call-out.
  for (const gone of ["Classics", "Audiobooks", "Hardcover", "Ebooks", "All genres"])
    await expect(page.getByRole("button", { name: gone, exact: true })).toHaveCount(0);
  await expect(page.getByText("Prefer turning pages?")).toHaveCount(0);
  const outside = start.filter((work) => !work.inLibrary);
  expect(outside.length).toBeGreaterThan(0);
  const what = (work: WorkResult) =>
    work.hasAudiobook && work.hasEbook ? "Audiobook and ebook" : work.hasAudiobook ? "Audiobook" : work.hasEbook ? "Ebook" : null;
  await expect(rowsOf(page, "On the server, not in your library")).toHaveCount(outside.length);
  for (const [index, work] of outside.entries())
    await expect(rowsOf(page, "On the server, not in your library").nth(index)).toHaveAccessibleName(
      [work.title, [work.author, what(work)].filter(Boolean).join(" · ")].join(" "),
    );
  // A row is a Book row: 64 high.
  expect((await rowsOf(page, "On the server, not in your library").first().boundingBox())!.height).toBe(64);
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-start-phone.png` });
  await page.setViewportSize(DESKTOP);
  await noOverflow(page);
  // One centred column beside the rail.
  const box = (await discover(page).boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(560);
  await page.screenshot({ path: `${OUT}/discover-start-desktop.png` });
  expect(errors).toEqual([]);
});

test("banks: the server's group with the library first, AudiobookDB's and Open Library's after, The Wasp Factory once; a result opens its Book page and Back restores the search", async ({ page }) => {
  const asked: string[] = [];
  const writes: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/works" || url.pathname.startsWith("/api/discover/")) asked.push(`${url.pathname}?${url.searchParams}`);
    if (request.method() !== "GET" && url.pathname.startsWith("/api/") && !url.pathname.startsWith("/api/progress")) writes.push(`${request.method()} ${url.pathname}`);
  });
  await page.goto("/#discover");
  await expect(field(page)).toBeVisible();
  await search(page, "banks");
  // All four searches run together.
  const searches = ["/api/works?q=banks", "/api/discover/audiobookdb?q=banks", "/api/discover/openlibrary?q=banks", "/api/discover/series?q=banks"];
  await expect.poll(() => asked).toEqual(expect.arrayContaining(searches));
  const server = rowsOf(page, "On the server");
  await expect(server.first()).toHaveAccessibleName("Matter Iain M. Banks · In your library");
  await expect(rowOf(page, "On the server", "The Wasp Factory").first()).toHaveAccessibleName("The Wasp Factory Iain Banks · Audiobook");
  // AudiobookDB includes the German translation, with its credit.
  const audiobooks = rowsOf(page, "From AudiobookDB");
  await banksAudiobooks(audiobooks);
  await expect(discover(page).getByRole("link", { name: "Data from AudiobookDB", exact: true })).toHaveAttribute("href", "https://audiobookdb.org");
  // Open Library: the book without an audiobook (The Bridge, unless an earlier run added it: then the server lists it);
  // its Excession is AudiobookDB's, listed once.
  await expect(discover(page).getByRole("button", { name: /^The Bridge Iain Banks\b/ })).toHaveCount(1);
  await expect(discover(page).getByRole("button", { name: /^Excession / })).toHaveCount(1);
  // The Wasp Factory is on the server, and AudiobookDB's: listed once, under the server.
  await expect(discover(page).getByRole("button", { name: /^The Wasp Factory / })).toHaveCount(1);
  expect(asked.some((url) => url.startsWith("/api/discover/hardcover"))).toBe(false);
  // Direct recording search is available before the catalogue lists.
  await expect(recordingRow(page)).toHaveAccessibleName("Search for a recording of “banks”");
  const lists = discover(page).getByRole("list");
  await expect(lists.first()).toHaveAccessibleName("Search for a recording");
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-results-phone.png`, fullPage: true });
  await page.setViewportSize(DESKTOP);
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-results-desktop.png`, fullPage: true });
  await page.setViewportSize(PHONE);

  // Excession opens as an AudiobookDB book not on the server; looking writes nothing.
  asked.length = 0;
  await audiobooks.nth(0).click();
  await expect(page).toHaveURL(/#book\/work-abdb-bk-excession$/);
  const book = page.getByRole("region", { name: "Book", exact: true });
  await expect(book.getByRole("heading", { level: 1 })).toHaveText("Excession");
  await expect(book.getByText("The description of Excession.")).toBeVisible();
  await expect(book.getByRole("link", { name: "Data from AudiobookDB", exact: true })).toHaveAttribute("href", "https://audiobookdb.org");
  await expect(book.getByRole("button", { name: "Back to Discover", exact: true })).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-audiobookdb-book-phone.png`, fullPage: true });
  await book.getByRole("button", { name: "Back to Discover", exact: true }).click();
  await expect(page).toHaveURL(/#discover$/);
  // The query and the results as they were left, without asking again.
  await expect(field(page)).toHaveValue("banks");
  await banksAudiobooks(rowsOf(page, "From AudiobookDB"));
  await expect(rowsOf(page, "On the server").first()).toHaveAccessibleName("Matter Iain M. Banks · In your library");
  expect(asked.filter((url) => url.includes("q="))).toEqual([]);
  expect(writes).toEqual([]);
  // A reload runs the kept query again.
  await page.reload();
  await expect(field(page)).toHaveValue("banks");
  await banksAudiobooks(rowsOf(page, "From AudiobookDB"));
  await expect.poll(() => asked).toEqual(expect.arrayContaining(searches));
});

test("a newer search keeps its ranked results when the previous four answers arrive late", async ({ page }) => {
  const paths = ["/api/works", "/api/discover/audiobookdb", "/api/discover/openlibrary", "/api/discover/series"];
  const held = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => paths.includes(url.pathname) && url.searchParams.get("q") === "Crossing", async (route) => {
    held.add(new URL(route.request().url()).pathname);
    await gate;
    await route.continue();
  });
  // The exact title is outside the library. Moving library works first would put a typo above it.
  await page.route("**/api/works?q=banks", (route) => route.fulfill({ json: { works: [
    { workId: "exact", title: "Banks", author: "Ada North", inLibrary: false, hasEbook: true },
    { workId: "near", title: "Bnaks", author: "Bea South", inLibrary: true },
  ] } }));
  await page.route("**/api/discover/openlibrary?q=banks", (route) => route.fulfill({ json: { books: [
    { provider: "openlibrary", id: "OL8801W", workId: "work-ol-OL8801W", title: "河岸", authors: ["A. Banks"] },
  ] } }));
  await page.goto("/#discover");
  await search(page, "Crossing");
  await expect.poll(() => held.size).toBe(paths.length);
  await search(page, "banks");
  await expect(discover(page).getByText("Die Wespenfabrik", { exact: true })).toBeVisible();
  await expect(discover(page).getByText(/^Searching for /)).toHaveCount(0);

  const late = paths.map((path) => page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === path && url.searchParams.get("q") === "Crossing";
  }).then((response) => response.finished()));
  release();
  await Promise.all(late);
  await discover(page).getByRole("radio", { name: "Series", exact: true }).click();
  await expect(discover(page).getByText("No series found.", { exact: true })).toBeVisible();
  await discover(page).getByRole("radio", { name: "Books", exact: true }).click();
  await expect(field(page)).toHaveValue("banks");
  const rows = rowsOf(page, "On the server");
  await expect(rows.first()).toHaveAccessibleName("Banks Ada North · Ebook");
  await expect(rows.nth(1)).toHaveAccessibleName("Bnaks Bea South · In your library");
  await expect(rowOf(page, "From AudiobookDB", "Die Wespenfabrik")).toHaveCount(1);
  await onlyRow(rowsOf(page, "From Open Library"), "河岸 A. Banks");
});

test("a search sent in the moment an answer of the previous one shows is asked", async ({ page }) => {
  const paths = ["/api/works", "/api/discover/audiobookdb", "/api/discover/openlibrary", "/api/discover/series"];
  const held = new Set<string>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => paths.includes(url.pathname) && url.searchParams.get("q") === "Crossing", async (route) => {
    const path = new URL(route.request().url()).pathname;
    held.add(path);
    // Open Library answers first; the others not at all while the test runs.
    if (path !== "/api/discover/openlibrary") return;
    await gate;
    await route.fulfill({ json: { books: [{ provider: "openlibrary", id: "OL8802W", workId: "work-ol-OL8802W", title: "The first answer", authors: ["Ada North"] }] } });
  });
  await page.goto("/#discover");
  await search(page, "Crossing");
  await expect.poll(() => held.size).toBe(paths.length);
  await field(page).fill("banks");
  // The new search goes as soon as the answer's row is in the page, before React has run that render's effects.
  await page.evaluate(() => {
    new MutationObserver((_, observer) => {
      if (!document.body.textContent!.includes("The first answer")) return;
      observer.disconnect();
      document.querySelector<HTMLFormElement>("form[role=search]")!.requestSubmit();
    }).observe(document.body, { childList: true, subtree: true });
  });
  release();
  await expect(discover(page).getByText("Die Wespenfabrik", { exact: true })).toBeVisible();
  await expect(discover(page).getByText(/^Searching for /)).toHaveCount(0);
  await expect(discover(page).getByText("The first answer", { exact: true })).toHaveCount(0);
});

test("an Open Library book without an audiobook: its Book page, Add to library through its placeholder, listed under the server after", async ({ page }) => {
  await page.goto("/#discover");
  await search(page, "the bridge");
  const row = discover(page).getByRole("button", { name: /^The Bridge Iain Banks\b/ });
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(page).toHaveURL(/#book\/work-ol-OL3000W$/);
  const book = page.getByRole("region", { name: "Book", exact: true });
  await expect(book.getByRole("heading", { level: 1 })).toHaveText("The Bridge");
  await expect(book.getByText("About The Bridge.")).toBeVisible();
  const added = page.waitForResponse((response) => response.request().method() === "PUT" && new URL(response.url()).pathname === "/api/works/work-ol-OL3000W/library");
  await book.getByRole("button", { name: "Add to library", exact: true }).click();
  expect(await (await added).json()).toEqual({ ok: true, workId: "work-ol-OL3000W" });
  await expect(book.getByRole("button", { name: "Add to library", exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(/#book\/work-ol-OL3000W$/);
  const work = await (await page.request.get("/api/works/work-ol-OL3000W")).json();
  expect([work.inLibrary, work.catalogue, work.recordings]).toEqual([true, undefined, []]);
  // Back in Discover the book is the server's now, in the library.
  await page.goto("/#discover");
  await search(page, "the bridge");
  await onlyRow(rowsOf(page, "On the server"), "The Bridge Iain Banks · In your library");
  await expect(group(page, "From Open Library")).toHaveCount(0);
  expect((await page.request.delete("/api/works/work-ol-OL3000W/library")).ok()).toBe(true);
});
test("Search for a recording opens the recording search for the words over Discover; Close returns to the results", async ({ page }) => {
  const releases: string[] = [];
  await page.route("**/api/discover/abb/releases?*", (route) => {
    releases.push(new URL(route.request().url()).searchParams.get("q") ?? "");
    return route.fulfill({ json: { results: [], nextPage: null } });
  });
  await page.route("**/api/discover/prowlarr/releases?*", (route) => route.fulfill({ json: { results: [] } }));
  await page.goto("/#discover");
  await search(page, "banks");
  await recordingRow(page).click();
  await expect(page).toHaveURL(/#discover\/get\/banks$/);
  // The Get sheet without a book (#576).
  const sheet = page.getByRole("dialog", { name: "Get audiobook", exact: true });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("searchbox", { name: "Search for a recording" })).toHaveValue("banks");
  await expect.poll(() => releases).toEqual(["banks"]);
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(/#discover$/);
  await expect(field(page)).toHaveValue("banks");
  await expect(rowsOf(page, "From AudiobookDB").first()).toHaveAccessibleName("Excession Iain M. Banks · 1996");
});

test("nothing found: one card and the recording row", async ({ page }) => {
  // Words of this test alone: another spec's book with the words searched for would be on the suite's server.
  const words = "Quillfeather Nonesuch";
  await page.goto("/#discover");
  await search(page, words);
  const nothing = discover(page).getByRole("status").filter({ hasText: "No books found" });
  await expect(nothing).toHaveText(`No books foundNothing on the server, on AudiobookDB or on Open Library matches “${words}”.`);
  for (const caption of ["On the server", "From AudiobookDB", "From Open Library"]) await expect(group(page, caption)).toHaveCount(0);
  await expect(recordingRow(page)).toHaveAccessibleName(`Search for a recording of “${words}”`);
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-nothing-phone.png` });
  await page.setViewportSize(DESKTOP);
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-nothing-desktop.png` });
});

test("a failed AudiobookDB search says so with its reason and Retry beside the other groups", async ({ page }) => {
  let fail = true;
  await page.route("**/api/discover/audiobookdb?*", (route) =>
    fail ? route.fulfill({ status: 502, json: { error: "AudiobookDB is not answering (503).", kind: "unreachable", provider: "audiobookdb" } }) : route.continue(),
  );
  await page.goto("/#discover");
  await search(page, "banks");
  await expect(rowsOf(page, "On the server").first()).toHaveAccessibleName("Matter Iain M. Banks · In your library");
  const failed = discover(page).getByRole("alert").filter({ hasText: "AudiobookDB could not be searched." });
  await expect(failed).toHaveText(/^AudiobookDB could not be searched\.AudiobookDB is not answering \(503\)\.Retry$/);
  await expect(group(page, "From AudiobookDB")).toHaveCount(0);
  // Open Library answers beside it: without AudiobookDB's answer its Excession is listed there.
  await expect(group(page, "From Open Library")).toBeVisible();
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-audiobookdb-failed-phone.png`, fullPage: true });
  await page.setViewportSize(DESKTOP);
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-audiobookdb-failed-desktop.png`, fullPage: true });
  await page.setViewportSize(PHONE);
  fail = false;
  await failed.getByRole("button", { name: "Retry", exact: true }).click();
  await banksAudiobooks(rowsOf(page, "From AudiobookDB"));
  await expect(failed).toHaveCount(0);
  await expect(rowsOf(page, "On the server").first()).toHaveAccessibleName("Matter Iain M. Banks · In your library");
  await expect(discover(page).getByRole("button", { name: /^Excession / })).toHaveCount(1);
});

test("no AudiobookDB key on the server: no failure, the administrator's line to Connections, and the other groups", async ({ page }) => {
  await page.route("**/api/discover/audiobookdb?*", (route) =>
    route.fulfill({ status: 409, json: { error: "Add the AudiobookDB API key first.", kind: "missing_key", provider: "audiobookdb" } }),
  );
  await page.goto("/#discover");
  await search(page, "banks");
  await expect(rowsOf(page, "On the server").first()).toHaveAccessibleName("Matter Iain M. Banks · In your library");
  await expect(group(page, "From Open Library")).toBeVisible();
  await expect(discover(page).getByRole("alert")).toHaveCount(0);
  const line = discover(page).getByRole("button", { name: "Add the AudiobookDB API key in Settings to search audiobooks", exact: true });
  await expect(line).toBeVisible();
  await line.click();
  await expect(page).toHaveURL(/#settings\/connections$/);
});
test("no Hardcover: the book search is AudiobookDB's and Open Library's; neither search asks for a Hardcover connection", async ({ page }) => {
  const hardcoverAsked: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/discover/hardcover")) hardcoverAsked.push(request.url());
  });
  await page.goto("/#discover");
  await expect(discover(page).getByRole("button", { name: /Connect Hardcover/ })).toHaveCount(0);
  await search(page, "banks");
  await expect(rowsOf(page, "On the server").first()).toHaveAccessibleName("Matter Iain M. Banks · In your library");
  await banksAudiobooks(rowsOf(page, "From AudiobookDB"));
  expect(hardcoverAsked).toEqual([]);
  await page.screenshot({ path: `${OUT}/discover-not-connected-phone.png` });
  // The series search (guard 18): series come from AudiobookDB since #721, so without Hardcover the Series segment
  // asks for no connection (its failure without AudiobookDB's key: series-discovery.spec.ts).
  await page.goto("/#discover");
  await discover(page).getByRole("radio", { name: "Series", exact: true }).click();
  await expect(discover(page).getByRole("radio", { name: "Series", exact: true })).toBeChecked();
  await expect(discover(page).getByText(/Connect Hardcover/)).toHaveCount(0);
});
test("someone who is not the administrator gets the recording row too (#966)", async ({ page }) => {
  await page.route("**/api/auth/status", (route) =>
    route.fulfill({ json: { required: true, authenticated: true, user: { id: 1, username: "reader", role: "user" } } }),
  );
  await page.goto("/#discover");
  await search(page, "banks");
  await expect(rowsOf(page, "From AudiobookDB").first()).toHaveAccessibleName("Excession Iain M. Banks · 1996");
  await expect(discover(page).getByRole("link", { name: "Data from AudiobookDB", exact: true })).toBeVisible();
  await expect(rowsOf(page, "On the server").first()).toBeVisible();
  await page.route("**/api/discover/abb/releases?*", (route) => route.fulfill({ json: { results: [], nextPage: null } }));
  await page.route("**/api/discover/prowlarr/releases?*", (route) => route.fulfill({ json: { results: [] } }));
  await expect(recordingRow(page)).toHaveAccessibleName("Search for a recording of “banks”");
  // And at the recording search's address: the Get sheet without a book.
  await page.goto("/#discover/get/banks");
  await expect(page).toHaveURL(/#discover\/get\/banks$/);
  await expect(page.getByRole("dialog", { name: "Get audiobook", exact: true })).toBeVisible();
});

test("choose books directly beside a book result, then Back restores the mixed search without a second request", async ({ page }) => {
  const searches: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.get("q") === "Crossing") searches.push(url.pathname);
  });
  const book = { workId: "crossing", title: "Crossing Two", author: "Ada North", inLibrary: true };
  await page.route("**/api/works?q=Crossing", (route) => route.fulfill({ json: { works: [book] } }));
  await page.goto("/#discover");
  await search(page, "Crossing");
  const match = group(page, "Series · 2").getByRole("button", { name: /^Choose books from The Crossing Ada North/ });
  await expect(match).toBeVisible();
  await expect(rowsOf(page, "On the server").first()).toHaveAccessibleName("Crossing Two Ada North · In your library");
  await expect(discover(page).getByText(/^Searching for /)).toHaveCount(0);
  await noOverflow(page);
  await page.screenshot({ path: `${OUT}/discover-book-series-phone.png` });
  await match.click();
  await expect(page).toHaveURL(/#series\/701\/add$/);
  await expect(page.getByRole("dialog").getByRole("heading", { name: "The Crossing", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#discover$/);
  await expect(field(page)).toHaveValue("Crossing");
  await expect(match).toBeVisible();
  await expect(rowsOf(page, "On the server").first()).toBeVisible();
  await discover(page).getByRole("radio", { name: "Series", exact: true }).click();
  await expect(match).toBeVisible();
  await discover(page).getByRole("radio", { name: "Books", exact: true }).click();
  await expect(rowsOf(page, "On the server").first()).toBeVisible();
  expect(searches.sort()).toEqual(["/api/discover/audiobookdb", "/api/discover/openlibrary", "/api/discover/series", "/api/works"]);
});

test("a series failure leaves Books intact and can be retried in Series", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/discover/series?*", (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 502, json: { error: "Series unavailable." } });
    return route.fulfill({ json: [1, 2, 3].map((id) => ({ id: String(id), name: `Banks ${id}`, author: "Iain Banks" })) });
  });
  await page.goto("/#discover");
  await search(page, "banks");
  await expect(rowsOf(page, "On the server").first()).toBeVisible();
  await expect(discover(page).getByText(/^Searching for /)).toHaveCount(0);
  await expect(discover(page).getByRole("alert")).toHaveCount(0);
  await discover(page).getByRole("radio", { name: "Series", exact: true }).click();
  await discover(page).getByRole("alert").getByRole("button", { name: "Retry" }).click();
  const series = group(page, "Series · 3").getByRole("listitem");
  await expect(series).toHaveCount(3);
  await discover(page).getByRole("radio", { name: "Books", exact: true }).click();
  await expect(series).toHaveCount(2);
  await discover(page).getByRole("button", { name: "Show all series" }).click();
  await expect(series).toHaveCount(3);
  expect(attempts).toBe(2);
});

test("series search: two equal names told apart by AudiobookDB's id, the chosen one opening", async ({ page }) => {
  // Series come from AudiobookDB since #721 (recorded answers: tests/series-browser-fixture.ts), on its text ids.
  await connectAudiobookDb(page);
  // The chosen series, 702, is one this account has not saved: another spec on the server may have saved it, so it is
  // removed here (its books stay) and saved back with the same books at the end.
  const saved = ((await (await page.request.get("/api/series")).json()) as { id: string }[]).some((series) => series.id === "702");
  const addedBefore = saved
    ? ((await (await page.request.get("/api/series/702")).json()) as { works: { id: string; added?: boolean }[] }).works.filter((work) => work.added).map((work) => work.id)
    : [];
  await unsaveSeries(page, "702");
  try {
    await page.goto("/#discover");
    await discover(page).getByRole("radio", { name: "Series", exact: true }).click();
    await search(page, "Crossing", "Search for a series");
    const rows = rowsOf(page, "Series · 2");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAccessibleName(/^The Crossing Ada North · 4 books( · Saved)? · AudiobookDB 701$/);
    await expect(rows.nth(1)).toHaveAccessibleName(/^The Crossing Bea South · 1 book( · Saved)? · AudiobookDB 702$/);
    await noOverflow(page);
    await page.screenshot({ path: `${OUT}/discover-series-phone.png` });
    await page.setViewportSize(DESKTOP);
    await noOverflow(page);
    await page.screenshot({ path: `${OUT}/discover-series-desktop.png` });
    await page.setViewportSize(PHONE);
    const opened: string[] = [];
    page.on("framenavigated", (frame) => frame === page.mainFrame() && opened.push(new URL(frame.url()).hash));
    const previews: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/api/discover/series/")) previews.push(path);
    });
    // The middle of this narrow row is the author's link; its cover opens the series.
    await rows.nth(1).click({ position: { x: 30, y: 30 } });
    // The row opens #series/702: a series this account has not saved opens as its page with Save series (#564), read
    // from AudiobookDB for the chosen series only.
    await expect.poll(() => opened).toContain("#series/702");
    const series = page.getByRole("region", { name: "Series", exact: true });
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(["The Crossing"]);
    await expect(series.getByText("Bea South · 1 book", { exact: true })).toBeVisible();
    await expect(series.getByRole("button", { name: "Save series", exact: true })).toBeVisible();
    await expect(series.getByRole("button", { name: "Back to Discover", exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(previews).toEqual(["/api/discover/series/702"]);
    // Back shows the series search as it was left.
    await page.goBack();
    await expect(page).toHaveURL(/#discover$/);
    await expect(field(page, "Search for a series")).toHaveValue("Crossing");
    await expect(rowsOf(page, "Series · 2")).toHaveCount(2);
  } finally {
    if (saved) expect((await page.request.post("/api/series", { data: { id: "702", bookIds: addedBefore } })).ok()).toBe(true);
  }
});

test("the Library's plus opens Discover with the field focused", async ({ page }) => {
  await page.goto("/#library");
  await page.getByRole("button", { name: "Add a book", exact: true }).click();
  await expect(page).toHaveURL(/#discover$/);
  await expect(field(page)).toBeFocused();
});

test("without a connection: Searching needs a connection.", async ({ page, context }) => {
  await page.goto("/#discover");
  await expect(field(page)).toBeVisible();
  await context.setOffline(true);
  await expect(discover(page).getByText("Searching needs a connection.", { exact: true })).toBeVisible();
  await context.setOffline(false);
  await expect(discover(page).getByText("Searching needs a connection.", { exact: true })).toHaveCount(0);
});

// Want to read on a catalogue row (#721 parts c1 and c2): the row's own action makes the provider book's work through
// its placeholder and puts it on Want to read; a second tap takes it off the work the first one made. The row is found
// in whichever group lists it: an earlier run (the other browser, or a Hardcover spec's import of the same title) leaves
// the book on the server, and then it is the server's row; the action is the same.
for (const [words, title, author, groupName] of [
  ["leviathan wakes", "Leviathan Wakes", "James S. A. Corey", "From AudiobookDB"],
  ["quiet shelf", "The Quiet Shelf", "Nora Reader", "From Open Library"],
] as const)
  test(`${groupName}: a row's Want to read action makes the book's work, puts it on Want to read and takes it off`, async ({ page }) => {
    const shot = groupName === "From AudiobookDB" ? "audiobookdb" : "openlibrary";
    await page.goto("/#discover");
    await search(page, words);
    // A Book row of the title (the administrator's recording row repeats the words).
    const bookRow = (within: ReturnType<typeof discover>) => within.getByRole("listitem").filter({ hasText: title, has: page.locator(".part-book-row-status") });
    const row = bookRow(discover(page));
    await expect(row).toHaveCount(1);
    const status = row.locator(".part-book-row-status");
    const wasInLibrary = (await status.textContent())!.endsWith("In your library");
    const fromProvider = (await bookRow(group(page, groupName)).count()) === 1;
    const add = row.getByRole("button", { name: `Add ${title} to Want to read`, exact: true });
    await expect(add).toHaveAttribute("aria-pressed", "false");
    const put = page.waitForResponse((response) => response.request().method() === "PUT" && /\/want-to-read$/.test(new URL(response.url()).pathname));
    await add.click();
    const answer = (await (await put).json()) as { ok: boolean; workId: string };
    expect(answer.ok).toBe(true);
    await expect(page.getByText("Added to Want to read", { exact: true })).toBeVisible();
    const remove = row.getByRole("button", { name: `Remove ${title} from Want to read`, exact: true });
    await expect(remove).toHaveAttribute("aria-pressed", "true");
    await expect(status).toHaveText(`${author} · Want to read`);
    const made = await (await page.request.get(`/api/works/${encodeURIComponent(answer.workId)}`)).json();
    expect([made.title, made.author, made.inLibrary, made.wantToRead, made.catalogue]).toEqual([title, author, true, true, undefined]);
    await noOverflow(page);
    if (fromProvider && test.info().project.name === "chromium") await page.screenshot({ path: `${OUT}/discover-want-to-read-${shot}-phone.png` });
    await page.setViewportSize(DESKTOP);
    await noOverflow(page);
    if (fromProvider && test.info().project.name === "chromium") await page.screenshot({ path: `${OUT}/discover-want-to-read-${shot}-desktop.png` });

    const deleted = page.waitForResponse((response) => response.request().method() === "DELETE" && /\/want-to-read$/.test(new URL(response.url()).pathname));
    await remove.click();
    const off = await deleted;
    expect(off.status()).toBe(200);
    expect(new URL(off.url()).pathname).toBe(`/api/works/${encodeURIComponent(answer.workId)}/want-to-read`);
    await expect(page.getByText("Removed from Want to read", { exact: true })).toBeVisible();
    await expect(add).toHaveAttribute("aria-pressed", "false");
    await expect(status).toHaveText(`${author} · In your library`);
    const after = await (await page.request.get(`/api/works/${encodeURIComponent(answer.workId)}`)).json();
    expect([after.inLibrary, after.wantToRead]).toEqual([true, false]);
    // Read again, the book is the server's, in the library, and not the provider's row as well.
    await search(page, words);
    await expect(rowOf(page, "On the server", title)).toHaveAccessibleName(`${title} ${author} · In your library`);
    await expect(bookRow(discover(page))).toHaveCount(1);
    if (!wasInLibrary) expect((await page.request.delete(`/api/works/${encodeURIComponent(answer.workId)}/library`)).ok()).toBe(true);
  });
