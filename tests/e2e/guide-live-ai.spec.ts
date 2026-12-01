// The optional AI and suggestion controls stay inside the docked Lookup card (ADR 0019).
import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readerFixture } from "../reader-fixture";
import { gotoRead } from "./read-face";
import { expectTextUncovered } from "./reader-bands";

test.use({ serviceWorkers: "block" });

test("a suggested entry, AI loading, freshness, refusal and offline mentions remain in the card", { tag: "@smoke" }, async ({ page, context }) => {
  const title = `Live lookup ${randomUUID().slice(0, 8)}`;
  const imported = await page.request.post("/api/import", { multipart: { title, author: "Live QA", file: { name: "audio.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } } });
  expect(imported.ok()).toBe(true);
  const work = await imported.json();
  try {
    const books = await (await page.request.get("/api/books")).json();
    const book = books.find((entry: { id: string }) => entry.id === work.id);
    const paragraph = "The lantern glowed in the hall. Katia walked beside the lantern through the quiet fields and the old stone walls.";
    const upload = await page.request.post(`/api/ebooks/import?workId=${book.workId}`, { multipart: { file: { name: "live.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title, bodies: [`<p>${paragraph} ${paragraph}</p>`, `<p>${paragraph}</p>`] }) } } });
    expect(upload.ok()).toBe(true);
    const ebook = (await upload.json()).id as string;
    const data = await (await page.request.get(`/api/reader/${ebook}`)).json();
    const section = data.sections.find((item: { paragraphs: unknown[] }) => item.paragraphs.length);
    const first = section.paragraphs[0];
    const state = { mode: "spoiler_free", cutoffOrdinal: section.paragraphs.length - 1, cutoffSentenceId: null, cutoffSectionIndex: section.index,
      cutoffSectionTitle: section.title, cutoffAtSectionEnd: true, cutoffPercent: 100, currentOrdinal: section.paragraphs.length - 1,
      currentSectionIndex: section.index, currentSectionTitle: section.title, behindReading: false,
      sections: [{ index: section.index, title: section.title, startOrdinal: 0, endOrdinal: section.paragraphs.length - 1 }] };
    const passage = { sentenceId: first.id, ordinal: 0, sectionIndex: section.index, sectionTitle: section.title, quote: "The lantern glowed in the hall." };
    await page.route(`**/api/ebooks/${ebook}/guide/lookup`, async (route) => {
      const input = route.request().postDataJSON();
      const common = { query: input.surface, state, liveAiEnabled: true, cachedAi: null };
      await route.fulfill({ json: input.entryId ? { ...common, kind: "entry", entry: { id: "katia", canonicalName: "Katia", entryKind: "person",
        coreIdentity: "Katia is a traveller.", recentContext: "She walks through the fields.", dontConfuseWith: [], aliases: [], firstIntroduced: passage, mostRecentBeforeHere: null, milestones: [] } }
        : { ...common, kind: "fallback", guidePrepared: true, earlierMentions: [passage], suggestion: { entryId: "katia", canonicalName: "Katia", kind: "person" } } });
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let asks = 0;
    await page.route(`**/api/ebooks/${ebook}/guide/ask`, async (route) => {
      asks++;
      if (asks === 1) await gate;
      if (asks === 2) return route.fulfill({ status: 429, json: { error: "Monthly Guide spend cap reached." } });
      await route.fulfill({ json: { cached: asks === 1, answer: asks === 3 ? "A refreshed explanation." : "A cached explanation.", modelId: "test", cutoffOrdinal: 0,
        cutoffSectionTitle: section.title, mode: "spoiler_free", stale: asks !== 3, newerMentions: asks === 3 ? 0 : 2, createdAt: 1 } });
    });
    await gotoRead(page, ebook);
    const room = page.locator(".reader-room.inline-reader");
    await expect(room.locator(".prepared-text")).toBeVisible();
    await expect(room.locator(".prepared-text")).toContainText("lantern");
    const pressLantern = async (page: Page) => {
      const point = await room.locator(".prepared-text").evaluate((host) => {
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const start = node.textContent?.indexOf("lantern") ?? -1;
          if (start < 0) continue;
          const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + 7);
          const rect = range.getBoundingClientRect();
          if (rect.width && rect.height) return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        }
        return null;
      });
      expect(point).not.toBeNull();
      await page.mouse.move(point!.x, point!.y);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
    };
    await pressLantern(page);
    const card = room.locator(".reader-lookup");
    await expect(card).toContainText("Did you mean");
    await expect(card).toContainText("The lantern glowed");
    await card.getByRole("button", { name: "Katia" }).click();
    await expect(card.getByRole("heading", { name: "Katia" })).toBeVisible();
    await card.getByRole("button", { name: "Ask AI about this passage" }).click();
    await expect(card.getByRole("status")).toContainText("Asking AI");
    await expectTextUncovered(room);
    release();
    await expect(card).toContainText("A cached explanation.");
    await expect(card).toContainText("2 newer mentions since this answer");
    await card.getByRole("button", { name: "Refresh" }).click();
    await expect(card).toContainText("Monthly Guide spend cap reached.");
    await card.getByRole("button", { name: "Refresh" }).click();
    await expect(card).toContainText("A refreshed explanation.");
    await expectTextUncovered(room);
    await card.getByRole("button", { name: "Close" }).click();
    await pressLantern(page);
    await expect(card).toContainText("The lantern glowed");
    await card.getByRole("button", { name: "Explain with AI" }).click();
    await expect(card).toContainText("A cached explanation.");
    await context.setOffline(true);
    await expect(card.getByRole("button", { name: "Explain with AI" })).toBeDisabled();
    await expect(card).toContainText("No connection. An AI answer needs one; the guide and earlier mentions work without.");
    await expect(card).toContainText("The lantern glowed");
    await expectTextUncovered(room);
  } finally {
    await context.setOffline(false);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.request.delete(`/api/library/${work.id}`);
  }
});
