import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readerFixture } from "../reader-fixture";
import { gotoRead } from "./read-face";
import { showControls } from "./reader-bands";

test.use({ serviceWorkers: "block" });

test("Guide navigation, controls and the desktop side panel @smoke", { tag: "@smoke" }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const title = `Guide page ${randomUUID().slice(0, 8)}`;
  const imported = await page.request.post("/api/import", { multipart: { title, author: "Guide QA", file: { name: "chapter.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(imported.ok()).toBe(true);
  const id = (await imported.json()).id;
  const book = (await (await page.request.get("/api/books")).json()).find((item: { id: string }) => item.id === id);
  const workId: string = book.workId;
  try {
    const upload = await page.request.post(`/api/ebooks/import?workId=${encodeURIComponent(workId)}`, { multipart: { file: { name: "guide.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title }) } } });
    expect(upload.ok()).toBe(true);
    const ebookId = (await upload.json()).id as string;
    let prepared = true;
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
    await page.goto(`/#book/${encodeURIComponent(workId)}`);
    await page.getByRole("button", { name: /^Guide / }).click();
    await expect(page.getByRole("heading", { name: "Guide", exact: true })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/guide$`));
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
    const phoneReader = page.locator(".reader-room");
    await expect(phoneReader.locator(".reader-viewport")).toBeVisible();
    await showControls(page, phoneReader);
    await phoneReader.locator(".reader-player").getByRole("button", { name: "Chapters", exact: true }).click();
    await page.getByRole("radio", { name: "Guide" }).click();
    await expect(page.getByRole("heading", { name: "Guide", exact: true })).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 800 });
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

    prepared = false;
    await page.route("**/api/auth/status", (route) => route.fulfill({ json: { required: false, authenticated: true, user: { id: 1, username: "reader", role: "user" } } }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#book/${encodeURIComponent(workId)}/guide`);
    await expect(page.getByText("Not prepared yet")).toBeVisible();
    await expect(page.getByRole("button", { name: /Prepare|Pause|Cancel|Retry|Resume/ })).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`);
  }
});
