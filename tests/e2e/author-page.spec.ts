// @projects firefox, mobile-iphone-slice13
// An author's page (`#discover/author/<name>`): opened by the author's name on a Book page, a Series page and a row of
// Discover; the books and series credited to the author and nothing that only matches the words; Back; a reload; the
// keyboard; a source that fails; no connection. The answers are those of tests/e2e/discover.spec.ts.
import { test, expect, type Page } from "@playwright/test";
import { noOverflow } from "./overflow";
import { connectAudiobookDb } from "./series-save";

test.use({ serviceWorkers: "block" });

const author = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const books = (page: Page, name: string) => author(page, name).getByRole("list", { name: /^Books · \d+$/ });
const search = async (page: Page, words: string) => {
  await page.goto("/#discover");
  const field = page.getByRole("searchbox", { name: "Search for a book", exact: true });
  await field.fill(words);
  await field.press("Enter");
};

test.beforeEach(async ({ page }) => {
  await connectAudiobookDb(page);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const host of ["https://images.audiobookdb.org/**", "https://covers.openlibrary.org/**"])
    await page.route(host, (route) => route.fulfill({ status: 404, body: "" }));
});

test("the author of a result opens the author's page; the rest of the row still opens the book; Back returns to the results", async ({ page }) => {
  await search(page, "banks");
  const results = page.getByRole("region", { name: "Discover", exact: true });
  const row = results.getByRole("button", { name: /^Excession Iain M\. Banks/ });
  await expect(row).toBeVisible();
  await results.getByRole("listitem").filter({ hasText: "Excession" }).getByRole("link", { name: "Iain M. Banks", exact: true }).click();
  await expect(page).toHaveURL(/#discover\/author\/Iain%20M\.%20Banks$/);
  const shown = author(page, "Iain M. Banks");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(["Iain M. Banks"]);
  await expect(books(page, "Iain M. Banks").getByRole("button", { name: /^Excession / })).toBeVisible();
  // Iain Banks is another credit, and his book only matches the words. The author's own name is no link here.
  await expect(shown.getByText("Die Wespenfabrik")).toHaveCount(0);
  await expect(shown.getByRole("link", { name: "Iain M. Banks", exact: true })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Main", exact: true }).getByRole("link", { name: "Discover" }).or(page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button", { name: "Discover" }))).toHaveAttribute("aria-current", "page");
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await noOverflow(page);
  }
  await page.setViewportSize({ width: 390, height: 844 });

  await books(page, "Iain M. Banks").getByRole("button", { name: /^Excession / }).click();
  const book = page.getByRole("region", { name: "Book", exact: true });
  await expect(book.getByRole("heading", { level: 1 })).toHaveText("Excession");
  await book.getByRole("button", { name: "Back to Iain M. Banks", exact: true }).click();
  await expect(books(page, "Iain M. Banks").getByRole("button", { name: /^Excession / })).toBeVisible();
  await shown.getByRole("button", { name: "Back to Discover", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search for a book", exact: true })).toHaveValue("banks");
  await expect(row).toBeVisible();
});

test("the author on a Book page is a link the keyboard opens; a reload keeps the author's page", async ({ page }) => {
  await page.goto("/#book/work-abdb-bk-excession");
  const book = page.getByRole("region", { name: "Book", exact: true });
  const link = book.getByRole("link", { name: "Iain M. Banks", exact: true });
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(books(page, "Iain M. Banks").getByRole("button", { name: /^Excession / })).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/#discover\/author\/Iain%20M\.%20Banks$/);
  await expect(books(page, "Iain M. Banks").getByRole("button", { name: /^Excession / })).toBeVisible();
  await author(page, "Iain M. Banks").getByRole("button", { name: "Back to the book", exact: true }).click();
  await expect(book.getByRole("heading", { level: 1 })).toHaveText("Excession");
});

test("a series' author opens the page with the author's series", async ({ page }) => {
  // The search for the name answers both series; the other one is Ada North's.
  const crossing = (id: string, by: string, count: number) => ({ id, name: "The Crossing", author: by, count, cover: null, saved: false });
  await page.route("**/api/discover/series?q=Bea%20South", (route) => route.fulfill({ json: [crossing("702", "Bea South", 1), crossing("701", "Ada North", 4)] }));
  await page.goto("/#series/702");
  const series = page.getByRole("region", { name: "Series", exact: true });
  await expect(series.getByText(/^Bea South · /)).toBeVisible();
  await series.getByRole("link", { name: "Bea South", exact: true }).click();
  const list = author(page, "Bea South").getByRole("list", { name: "Series · 1", exact: true });
  // Its row opens the series, and Choose books stays an action of its own.
  await expect(list.getByRole("button", { name: /^Choose books from The Crossing/ })).toBeVisible();
  // A tap on the series' cover opens it too: the cover lies over the row's button.
  await list.locator(".library-series-stack").click({ force: true });
  await expect(page).toHaveURL(/#series\/702$/);
});

test("the author's tap area in a row reaches under the line and leaves the title to the row", async ({ page }) => {
  await search(page, "banks");
  const results = page.getByRole("region", { name: "Discover", exact: true });
  const item = results.getByRole("listitem").filter({ hasText: "Excession" });
  const link = item.getByRole("link", { name: "Iain M. Banks", exact: true });
  await link.scrollIntoViewIfNeeded();
  const area = (await link.boundingBox())!;
  const title = (await item.getByText("Excession", { exact: true }).boundingBox())!;
  expect(area.height).toBeGreaterThanOrEqual(24);
  expect(area.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
  const opens = (y: number) => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, { x: area.x + 20, y });
  expect(await opens(title.y + title.height - 3)).toBe("discover-row-open");
  expect(await opens(area.y + 2)).toBe("author-link");
  // Its lowest point, under the letters, takes the tap: no box above cuts it off.
  await page.mouse.click(area.x + 20, area.y + area.height - 2);
  await expect(page).toHaveURL(/#discover\/author\/Iain%20M\.%20Banks$/);
});

test("from the Book page, the page of a book's two authors shows their book, whose row links each of them", async ({ page }) => {
  const both = "Terry Pratchett, Neil Gaiman";
  const hit = { provider: "audiobookdb", title: "Good Omens", year: 1990, cover: null };
  const omens = { ...hit, id: "bk-omens", authors: ["Terry Pratchett", "Neil Gaiman"], workId: "w-omens", onServer: true };
  const mort = { ...hit, id: "bk-mort", title: "Mort", authors: ["Terry Pratchett"], workId: "work-abdb-bk-mort", onServer: false };
  await page.route("**/api/discover/audiobookdb?**", (route) => route.fulfill({ json: { books: [omens, mort] } }));
  await page.route("**/api/works?q=**", (route) =>
    route.fulfill({ json: { works: [{ workId: "w-omens", title: "Good Omens", author: both, cover: "", hasAudiobook: true, hasEbook: false, inLibrary: false }] } }));
  // The way there: the author's line of a Book page, which has the two names as one text.
  await page.route("**/api/works/work-abdb-bk-excession", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...(await answer.json()), author: both } });
  });
  await page.goto("/#book/work-abdb-bk-excession");
  await page.getByRole("region", { name: "Book", exact: true }).getByRole("link", { name: both, exact: true }).click();
  await expect(page).toHaveURL(/#discover\/author\/Terry%20Pratchett%2C%20Neil%20Gaiman$/);
  const shown = author(page, both).getByRole("list", { name: "Books · 1", exact: true });
  await expect(shown.getByRole("button", { name: /^Good Omens Terry Pratchett, Neil Gaiman/ })).toBeVisible();
  await expect(shown.getByRole("link")).toHaveText(["Terry Pratchett", "Neil Gaiman"]);
  await shown.getByRole("link", { name: "Terry Pratchett", exact: true }).click();
  await expect(author(page, "Terry Pratchett").getByRole("list", { name: "Books · 2", exact: true })).toBeVisible();
});

test("a source that fails says so with Retry beside the author's other books, and no connection says so", async ({ page, context }) => {
  let failing = true;
  await page.route("**/api/discover/audiobookdb?**", (route) =>
    failing ? route.fulfill({ status: 502, json: { error: "AudiobookDB did not answer." } }) : route.fallback());
  await page.goto("/#discover/author/Iain%20Banks");
  const shown = author(page, "Iain Banks");
  await expect(books(page, "Iain Banks").getByRole("button", { name: /^The Bridge / })).toBeVisible();
  await expect(shown.getByText(/AudiobookDB did not answer/)).toBeVisible();
  failing = false;
  await shown.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(books(page, "Iain Banks").getByRole("button", { name: /^Die Wespenfabrik / })).toBeVisible();
  await context.setOffline(true);
  await expect(shown.getByText("Searching needs a connection.", { exact: true })).toBeVisible();
  await context.setOffline(false);
  await expect(shown.getByText("Searching needs a connection.", { exact: true })).toHaveCount(0);
});

test("an author with nothing found says so", async ({ page }) => {
  await page.goto("/#discover/author/Nobody%20Of%20That%20Name");
  await expect(author(page, "Nobody Of That Name").getByRole("status").filter({ hasText: "No books found" })).toBeVisible();
});
