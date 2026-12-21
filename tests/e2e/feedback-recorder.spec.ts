// @projects mobile-chrome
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
    // The isolated fleet namespace has only loopback, but this test's disposable server is reachable there.
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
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
  await expect(page.getByLabel("Include a redacted screenshot (no text or images)")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Idea", exact: true })).toBeDisabled();
  await expect(page.getByText(/This note may already have been sent/)).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("sonder:unauthorized")));
  await page.getByLabel("Username", { exact: true }).fill("admin");
  await page.getByLabel("Password", { exact: true }).fill("synthetic");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByLabel("Include a redacted screenshot (no text or images)")).toBeDisabled();
  await expect(page.getByText(/This note may already have been sent/)).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Audio saved. Transcribing…")).toBeVisible();
  expect(uploads).toHaveLength(2);
  for (const upload of uploads) expect(upload).not.toContain('name="screenshot"');
  await page.evaluate(() => { (window as any).__feedbackNow += 121_000; });
  await page.getByRole("button", { name: "Close voice feedback" }).click();
  await page.getByRole("button", { name: "Last voice note" }).click();
  await expect(page.getByText("Synthetic transcript")).toBeVisible();
});

test("a lost upload response freezes the original attachment choice until discard", async ({ page }) => {
  await recorder(page);
  const uploads: string[] = [];
  const keys: string[] = [];
  await page.route("**/api/feedback/voice", async (route) => {
    uploads.push(route.request().postDataBuffer()?.toString("latin1") || "");
    keys.push(route.request().headers()["x-sonder-feedback-id"] || "");
    if (uploads.length === 1) await route.abort("connectionreset");
    else await route.fulfill({ json: { report: { id: 44 } } });
  });
  await page.goto("/");
  await start(page, 1);
  await finish(page, 0, 7);
  const screenshot = page.getByLabel("Include a redacted screenshot (no text or images)");
  await expect(screenshot).toBeChecked();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText(/This note may already have been sent/)).toBeVisible();
  await expect(screenshot).toBeChecked();
  await expect(screenshot).toBeDisabled();
  await expect(page.getByText(/Discard removes the local draft/)).toBeVisible();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByText("Audio saved. Transcribing…")).toBeVisible();
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  for (const upload of uploads) expect(upload).toContain('name="screenshot"');
});

test("failed screenshot redaction is disclosed and omitted from the upload", async ({ page }) => {
  await recorder(page);
  await page.addInitScript(() => { HTMLCanvasElement.prototype.toBlob = function (callback) { callback(null); }; });
  let upload = "";
  await page.route("**/api/feedback/voice", async (route) => {
    upload = route.request().postDataBuffer()?.toString("latin1") || "";
    await route.fulfill({ json: { report: { id: 45 } } });
  });
  await page.goto("/");
  await start(page, 1);
  await finish(page, 0, 7);
  await expect(page.getByText("No screenshot is attached.")).toBeVisible();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Audio saved. Transcribing…")).toBeVisible();
  expect(upload).not.toContain('name="screenshot"');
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

test("re-record replaces the reviewed draft and ignores old recorder callbacks", async ({ page }) => {
  await recorder(page);
  const uploads: Buffer[] = [];
  await page.route("**/api/feedback/voice", async (route) => {
    uploads.push(route.request().postDataBuffer() || Buffer.alloc(0));
    await route.fulfill({ json: { report: { id: 43 } } });
  });
  await page.goto("/");
  await start(page, 1);
  await finish(page, 0, 7);
  await page.getByRole("button", { name: "Re-record", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__feedbackRecorders.length)).toBe(2);
  await page.evaluate(() => (window as any).__feedbackRecorders[0].finish(1));
  expect(await page.evaluate(() => (window as any).__feedbackStreams[1].track.stopped)).toBe(false);
  await finish(page, 1, 9);
  expect(uploads).toHaveLength(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Audio saved. Transcribing…")).toBeVisible();
  expect(uploads).toHaveLength(1);
  expect(uploads[0].includes(Buffer.alloc(1024, 9))).toBe(true);
  expect(uploads[0].includes(Buffer.alloc(1024, 7))).toBe(false);
});

test("holding and releasing the microphone stops the note for review", async ({ page }) => {
  await page.clock.install();
  await recorder(page);
  await page.goto("/");
  const button = page.getByRole("button", { name: /Record voice feedback/ });
  await button.dispatchEvent("pointerdown", { button: 0, pointerId: 1, pointerType: "touch", clientX: 340, clientY: 500 });
  await expect.poll(() => page.evaluate(() => (window as any).__feedbackRecorders.length)).toBe(1);
  await page.evaluate(() => { (window as any).__feedbackNow += 1500; });
  await page.clock.fastForward(1500);
  await page.getByRole("button", { name: "Stop and review voice feedback" }).dispatchEvent("pointerup", { button: 0, pointerId: 1, pointerType: "touch", clientX: 340, clientY: 500 });
  await expect.poll(() => page.evaluate(() => (window as any).__feedbackRecorders[0].state)).toBe("inactive");
  await page.evaluate(() => (window as any).__feedbackRecorders[0].finish(5));
  await expect(page.getByText(/Review voice note/)).toBeVisible();
});

test("the three-minute recording limit stops the microphone", async ({ page }) => {
  await page.clock.install();
  await recorder(page);
  await page.goto("/");
  await start(page, 1);
  await page.evaluate(() => { (window as any).__feedbackNow += 179_000; });
  await page.clock.fastForward(179_000);
  await expect.poll(() => page.evaluate(() => (window as any).__feedbackRecorders[0].state)).toBe("inactive");
  await page.evaluate(() => (window as any).__feedbackRecorders[0].finish(6));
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
  // A deterministic silent audiobook avoids depending on an audio sink in the isolated fleet namespace.
  await page.addInitScript(() => {
    const playing = new WeakSet<HTMLMediaElement>();
    Object.defineProperty(HTMLMediaElement.prototype, "paused", { configurable: true, get() { return !playing.has(this); } });
    HTMLMediaElement.prototype.play = function () {
      playing.add(this);
      this.dispatchEvent(new Event("play"));
      this.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function () {
      if (playing.delete(this)) this.dispatchEvent(new Event("pause"));
    };
  });
  await page.goto("/");
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  await openListen(page);
  await expect(nowPlaying(page).getByRole("button", { name: /Record voice feedback/ })).toBeVisible();
  await expect(nowPlaying(page).getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await start(page, 1);
  await expect(nowPlaying(page).getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await nowPlaying(page).getByRole("button", { name: /Sleep timer/ }).click();
  const nested = page.getByRole("dialog", { name: "Sleep timer", exact: true });
  await expect(nested.getByRole("button", { name: "Stop and review voice feedback" })).toBeVisible();
  await nested.getByRole("button", { name: "Stop and review voice feedback" }).focus();
  await expect(nested.getByRole("button", { name: "Stop and review voice feedback" })).toBeFocused();
  await nested.getByRole("button", { name: "Done", exact: true }).click();
  expect(await page.evaluate(() => (window as any).__feedbackRecorders[0].state)).toBe("recording");
  await finish(page, 0, 4);
  await expect(nowPlaying(page).getByText(/Review voice note/)).toBeVisible();
  await nowPlaying(page).getByRole("button", { name: "Discard", exact: true }).click();
  await expect(nowPlaying(page).getByRole("button", { name: "Pause", exact: true })).toBeVisible();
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
    await page.evaluate(async () => {
      await Promise.race([
        document.querySelector<HTMLElement>(".now-playing-screen")!.requestFullscreen(),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("Fullscreen request timed out")), 5000)),
      ]);
    });
    await start(page, 1);
    const stop = nowPlaying(page).getByRole("button", { name: "Stop and review voice feedback" });
    await stop.focus();
    await page.evaluate(async () => { await document.exitFullscreen(); });
    await expect(stop).toBeFocused();
    await page.evaluate(async () => { await document.querySelector<HTMLElement>(".now-playing-screen")!.requestFullscreen(); });
    await expect(stop).toBeFocused();
    expect(await page.evaluate(() => (window as any).__feedbackRecorders[0].state)).toBe("recording");
    await finish(page, 0, 8);
    await expect(nowPlaying(page).getByText(/Review voice note/)).toBeVisible();
  } finally {
    await page.evaluate(async () => { if (document.fullscreenElement) await document.exitFullscreen(); }).catch(() => {});
    await page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`).catch(() => {});
  }
});

test("an interrupted voice upload survives reload and retries with the original key @smoke", async ({ page }) => {
  await recorder(page);
  const keys: string[] = [];
  await page.route("**/api/feedback/voice", async (route) => {
    keys.push(route.request().headers()["x-sonder-feedback-id"]);
    if (keys.length === 1) return; // Leave the first request pending until the tab reloads.
    expect(route.request().postDataBuffer()?.toString("latin1")).toContain('name="audio"');
    await route.fulfill({ json: { report: { id: 44 } } });
  });
  await page.goto("/");
  await start(page, 1);
  await finish(page, 0, 7);
  // Keep the simulated recording duration from dating the saved draft in the future on reload.
  await page.evaluate(() => { Date.now = () => new Date().getTime(); });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(() => keys.length).toBe(1);
  await expect(page.getByRole("button", { name: "Stop waiting" })).toBeVisible();
  await page.reload();
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeVisible();
  expect(keys).toHaveLength(1);
  await retry.click();
  await expect(page.getByText("Audio saved. Transcribing…")).toBeVisible();
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});
