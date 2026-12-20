import { test, expect, type Page } from "@playwright/test";
import { playFromLibrary } from "./library-play";
import { nowPlaying, openListen } from "./now-playing";
import { readerFixture } from "../reader-fixture";

test.use({ serviceWorkers: "block" });

async function recorder(page: Page) {
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { required: true, authenticated: true, user: { id: 1, username: "admin", role: "admin" } } }));
  await page.route("**/api/auth/login", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/api/feedback/voice/config", (route) => route.fulfill({ json: { enabled: true } }));
  await page.addInitScript(() => {
    const w = window as any;
    w.__feedbackNow = Date.now();
    Date.now = () => w.__feedbackNow;
    w.__feedbackRecorders = [];
    w.__feedbackStreams = [];
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      getUserMedia: async () => {
        const track = { stopped: false, stop() { this.stopped = true; } };
        const stream = { getTracks: () => [track], track };
        w.__feedbackStreams.push(stream);
        return stream;
      },
    } });
    class SyntheticRecorder {
      static isTypeSupported() { return true; }
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { w.__feedbackRecorders.push(this); }
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; }
      finish(byte: number) {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(1024).fill(byte)], { type: this.mimeType }) });
        this.onstop?.();
      }
    }
    Object.defineProperty(window, "MediaRecorder", { configurable: true, value: SyntheticRecorder });
  });
}

async function start(page: Page, number: number) {
  await page.getByRole("button", { name: /Record voice feedback/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__feedbackRecorders.length)).toBe(number);
}

async function finish(page: Page, index: number, byte: number) {
  await page.evaluate(() => { (window as any).__feedbackNow += 1500; });
  await page.getByRole("button", { name: "Stop and review voice feedback" }).click();
  await page.evaluate(([i, b]) => (window as any).__feedbackRecorders[i].finish(b), [index, byte]);
  await expect(page.getByText(/Review voice note/)).toBeVisible();
}

test("retains category and screenshot exclusion across sign-in and a failed retry", async ({ page }) => {
  await recorder(page);
  const uploads: string[] = [];
  await page.route("**/api/feedback/voice", async (route) => {
    uploads.push(route.request().postDataBuffer()?.toString("latin1") || "");
    await route.fulfill(uploads.length === 1 ? { status: 503, json: { error: "Synthetic failure" } } : { json: { report: { id: 42 } } });
  });
  await page.route("**/api/feedback/mine/42", (route) => route.fulfill({ json: { transcriptStatus: "done", transcript: "Synthetic transcript" } }));
  await page.goto("/");
  await start(page, 1);
  await finish(page, 0, 7);
  await page.getByRole("button", { name: "Idea", exact: true }).click();
  await page.getByLabel("Include a redacted screenshot (no text or images)").uncheck();
  await page.evaluate(() => window.dispatchEvent(new Event("sonder:unauthorized")));
  await page.getByLabel("Username", { exact: true }).fill("admin");
  await page.getByLabel("Password", { exact: true }).fill("synthetic");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("button", { name: "Idea", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("Include a redacted screenshot (no text or images)")).not.toBeChecked();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Synthetic failure");
  await expect(page.getByLabel("Include a redacted screenshot (no text or images)")).not.toBeChecked();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Audio saved. Transcribing…")).toBeVisible();
  expect(uploads).toHaveLength(2);
  for (const upload of uploads) expect(upload).not.toContain('name="screenshot"');
  await page.evaluate(() => { (window as any).__feedbackNow += 121_000; });
  await page.getByRole("button", { name: "Close voice feedback" }).click();
  await page.getByRole("button", { name: "Last voice note" }).click();
  await expect(page.getByText("Synthetic transcript")).toBeVisible();
});

test("discarded recorder callbacks cannot stop or replace the next recording", async ({ page }) => {
  await recorder(page);
  await page.goto("/");
  await start(page, 1);
  await page.getByRole("button", { name: "Discard voice note" }).click();
  await start(page, 2);
  await page.evaluate(() => (window as any).__feedbackRecorders[0].finish(1));
  expect(await page.evaluate(() => (window as any).__feedbackStreams[1].track.stopped)).toBe(false);
  await expect(page.getByRole("button", { name: "Stop and review voice feedback" })).toBeVisible();
  await finish(page, 1, 9);
  await expect(page.getByText(/Review voice note/)).toBeVisible();
});

test("text retry keeps its draft key, while edits and new submissions get new keys", async ({ page }) => {
  await recorder(page);
  const keys: string[] = [];
  await page.route("**/api/feedback", async (route) => {
    keys.push(route.request().headers()["x-sonder-feedback-id"] || "");
    await route.fulfill(keys.length <= 2 ? { status: 503, json: { error: "Synthetic failure" } } : { json: { ok: true, report: { id: keys.length } } });
  });
  await page.route("**/api/feedback/admin", (route) => route.fulfill({ json: { reports: [] } }));
  await page.route("**/api/feedback/admin/health", (route) => route.fulfill({ json: { configured: false, reachable: null, counts: [], audioRetentionDays: 90 } }));
  await page.goto("/#settings/feedback");
  const message = page.getByLabel("Your message");
  await message.fill("Synthetic first report");
  await page.getByRole("button", { name: "Send feedback" }).click();
  await expect(page.getByRole("alert")).toContainText("Synthetic failure");
  await page.getByRole("button", { name: "Send feedback" }).click();
  await expect.poll(() => keys.length).toBe(2);
  await message.fill("Synthetic edited report");
  await page.getByRole("button", { name: "Send feedback" }).click();
  await expect(page.getByText("Feedback saved for review. Thank you.")).toBeVisible();
  await message.fill("Synthetic edited report");
  await page.getByRole("button", { name: "Send feedback" }).click();
  await expect.poll(() => keys.length).toBe(4);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
  expect(keys[3]).not.toBe(keys[2]);
});

test("recording remains usable through Now playing and a nested Radix dialog", async ({ page }) => {
  await recorder(page);
  await page.goto("/");
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  await openListen(page);
  await expect(nowPlaying(page).getByRole("button", { name: /Record voice feedback/ })).toBeVisible();
  await start(page, 1);
  await nowPlaying(page).getByRole("button", { name: /Sleep timer/ }).click();
  const nested = page.getByRole("dialog", { name: "Sleep timer", exact: true });
  await expect(nested.getByRole("button", { name: "Stop and review voice feedback" })).toBeVisible();
  await nested.getByRole("button", { name: "Stop and review voice feedback" }).focus();
  await expect(nested.getByRole("button", { name: "Stop and review voice feedback" })).toBeFocused();
  await nested.getByRole("button", { name: "Done", exact: true }).click();
  expect(await page.evaluate(() => (window as any).__feedbackRecorders[0].state)).toBe("recording");
  await finish(page, 0, 4);
  await expect(nowPlaying(page).getByText(/Review voice note/)).toBeVisible();
});

test("a recording stays active as a full-screen sheet closes", async ({ page }) => {
  await recorder(page);
  await page.goto("/#discover/get/synthetic");
  const sheet = page.getByRole("dialog", { name: "Get audiobook", exact: true });
  await expect(sheet.getByRole("button", { name: /Record voice feedback/ })).toBeVisible();
  await start(page, 1);
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop and review voice feedback" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__feedbackRecorders[0].state)).toBe("recording");
  await finish(page, 0, 6);
});

test("the recorder remains inside the Read dialog in browser fullscreen", async ({ page }) => {
  await recorder(page);
  const uploaded = await page.request.post("/api/ebooks/import", { multipart: { file: {
    name: "Synthetic.epub", mimeType: "application/epub+zip", buffer: await readerFixture({ title: "Synthetic feedback reader" }),
  } } });
  expect(uploaded.ok()).toBe(true);
  const id = (await uploaded.json()).id;
  const entries = await (await page.request.get("/api/ebooks")).json();
  const workId = entries.find((entry: { id: string }) => entry.id === id).workId;
  try {
    await page.goto(`/#read/${encodeURIComponent(workId)}`);
    await expect(nowPlaying(page).locator(".reader-room")).toBeVisible();
    await expect(nowPlaying(page).getByRole("button", { name: /Record voice feedback/ })).toBeVisible();
    await page.evaluate(async () => { await document.querySelector<HTMLElement>(".now-playing-screen")!.requestFullscreen(); });
    await start(page, 1);
    await finish(page, 0, 8);
    await expect(nowPlaying(page).getByText(/Review voice note/)).toBeVisible();
  } finally {
    await page.evaluate(async () => { if (document.fullscreenElement) await document.exitFullscreen(); });
    await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`);
  }
});
