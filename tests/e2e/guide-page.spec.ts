import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { gotoRead } from "./read-face";
import { showControls } from "./reader-bands";

test.use({ serviceWorkers: "block" });
const made: string[] = [];
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  for (const workId of made.splice(0)) await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`);
});

async function fixture(page: Page) {
  const title = `Guide page ${randomUUID().slice(0, 8)}`;
  const imported = await page.request.post("/api/import", { multipart: { title, author: "Guide QA", file: { name: "chapter.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(imported.ok()).toBe(true);
  const id = (await imported.json()).id;
  const book = (await (await page.request.get("/api/books")).json()).find((item: { id: string }) => item.id === id);
  const workId: string = book.workId;
  made.push(workId);
  const upload = await page.request.post(`/api/ebooks/import?workId=${encodeURIComponent(workId)}`, { multipart: { file: { name: "guide.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title }) } } });
  expect(upload.ok()).toBe(true);
  return { workId, ebookId: (await upload.json()).id as string };
}

/** Immediate responses make each interaction independent of the Guide's background polling. */
async function mockGuide(page: Page, ebookId: string, initiallyPrepared = true) {
  let prepared = initiallyPrepared;
  const sections = [{ index: 0, title: "One", startOrdinal: 0, endOrdinal: 4 }, { index: 1, title: "Two", startOrdinal: 5, endOrdinal: 9 }];
  const state = { mode: "spoiler_free", cutoffOrdinal: 4, cutoffSentenceId: "0:4", cutoffSectionIndex: 0, cutoffSectionTitle: "One", cutoffPercent: 40, currentOrdinal: 9, currentSectionIndex: 1, currentSectionTitle: "Two", behindReading: true, sections };
  const entry = { id: "alice", canonicalName: "Alice", kind: "person", firstOrdinal: 0, firstSentenceId: "0:0", firstSection: 0, firstSectionTitle: "One", coreIdentity: "A curious traveller.", recentContext: "She follows a rabbit.", aliases: [], mentionCount: 1, inCurrentSection: true };
  await page.route(`**/api/ebooks/${encodeURIComponent(ebookId)}/guide**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/state") && route.request().method() === "PUT") {
      const change = route.request().postDataJSON();
      if (change.mode) state.mode = change.mode;
      if (change.action === "step_back") state.cutoffOrdinal = 0;
      if (change.action === "step_forward" || change.action === "update_to_position") state.cutoffOrdinal = state.currentOrdinal;
      state.behindReading = state.mode === "spoiler_free" && state.currentOrdinal > state.cutoffOrdinal;
      await route.fulfill({ json: state });
    } else {
      const active = prepared ? { buildId: "fixture", status: "ready", entries: 1, completedChunks: 1, totalChunks: 1, completedEndOrdinal: 9, modelId: null, error: null, updatedAt: 1 } : null;
      await route.fulfill({ json: { build: { active, rebuild: null }, state, sections, kinds: ["person"], entries: prepared ? [entry] : [], readyUpToSectionTitle: null } });
    }
  });
  return { setPrepared: (value: boolean) => { prepared = value; } };
}

test("phone Guide navigation, mode and cutoff controls", { tag: "@smoke" }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { workId, ebookId } = await fixture(page);
  await mockGuide(page, ebookId);
  await page.goto(`/#book/${encodeURIComponent(workId)}`);
  await page.getByRole("button", { name: /^Guide / }).click();
  await expect(page.getByRole("heading", { name: "Guide", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/guide$/);
  await page.getByRole("radio", { name: "Bookmarks" }).click();
  await page.getByRole("radio", { name: "Chapters" }).click();
  await page.getByRole("radio", { name: "Guide" }).click();
  await expect(page.getByRole("button", { name: "Update to my position" })).toBeVisible();
  await page.getByRole("radio", { name: "Complete", exact: true }).click();
  await expect(page.getByText("Showing the whole book. May contain spoilers.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Update to my position" })).toHaveCount(0);
  await page.getByRole("radio", { name: "Spoiler-free" }).click();
  await page.getByRole("button", { name: "One chapter back" }).click();
  await expect(page.getByRole("button", { name: "One chapter back" })).toBeDisabled();
  await page.getByRole("button", { name: "One chapter forward" }).click();
  await expect(page.getByRole("button", { name: "One chapter forward" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Update to my position" })).toHaveCount(0);
  await page.getByRole("button", { name: "In this section" }).click();
  await expect(page.getByRole("button", { name: "In this section" })).toHaveAttribute("aria-pressed", "true");
  await gotoRead(page, ebookId);
  const reader = page.locator(".reader-room");
  await expect(reader.locator(".reader-viewport")).toBeVisible();
  await showControls(page, reader);
  await reader.locator(".reader-player").getByRole("button", { name: "Chapters", exact: true }).click();
  await page.getByRole("radio", { name: "Guide" }).click();
  await expect(page.getByRole("heading", { name: "Guide", exact: true })).toBeVisible();
});

test("desktop Guide panel docks beside the text", { tag: "@smoke" }, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { ebookId } = await fixture(page);
  await mockGuide(page, ebookId);
  await gotoRead(page, ebookId);
  const room = page.locator(".reader-room");
  await expect(room.locator(".reader-viewport")).toBeVisible();
  await room.getByRole("button", { name: "Show the guide" }).click();
  const panel = room.getByRole("complementary", { name: "Guide" });
  await expect(panel).toBeVisible();
  await expect(room.locator(".reader-viewport")).not.toHaveAttribute("data-spread", "two");
  const textBox = (await room.locator(".reader-viewport").boundingBox())!;
  const panelBox = (await panel.boundingBox())!;
  expect(textBox.x + textBox.width).toBeLessThanOrEqual(panelBox.x);
  await panel.getByRole("button", { name: "Hide the guide" }).click();
});

test("non-admin Guide has no preparation actions", { tag: "@smoke" }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { workId, ebookId } = await fixture(page);
  const guide = await mockGuide(page, ebookId, false);
  // Set the role before the App's first authentication request, so isAdmin() reads the regular-user role.
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { required: false, authenticated: true, user: { id: 1, username: "reader", role: "user" } } }));
  await page.goto(`/#book/${encodeURIComponent(workId)}/guide`);
  await expect(page.getByText("Not prepared yet")).toBeVisible();
  await expect(page.getByRole("button", { name: "Prepare the guide", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Prepare again", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Pause|Cancel|Retry|Resume/ })).toHaveCount(0);
  guide.setPrepared(true);
  await page.reload();
  await expect(page.locator(".guide-entries").getByRole("button", { name: /Alice/ }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Prepare again", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Prepare the guide", exact: true })).toHaveCount(0);
});
