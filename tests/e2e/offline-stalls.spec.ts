// @projects firefox, mobile-iphone-slice13-sw
// A stream that stops on its way, or whose next chapter the server no longer answers: the device copy takes over
// (split from offline-restart.spec.ts, #908).
import { test, expect, type BrowserContext } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installOfflineBooks, fresh, launch, saveOnDevice, storedChoice, playKept } from "./offline-books";

installOfflineBooks(test);

// Lets a test read the playback position: the player's audio element is not in the page.
const exposeAudio = (context: BrowserContext) =>
  context.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      (window as unknown as { __audio: HTMLMediaElement }).__audio = this;
      return play.call(this);
    };
  });
/** Keeps the element's last word on its stream: `waiting` or `stalled` arms the app's stall deadline (10 s), `playing` ends it. */
const watchStalls = (context: BrowserContext) =>
  context.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    const stream = ((window as unknown as { __stream: { last: string } }).__stream = { last: "" });
    const watched = new WeakSet<HTMLMediaElement>();
    HTMLMediaElement.prototype.play = function () {
      if (!watched.has(this)) {
        watched.add(this);
        for (const event of ["playing", "waiting", "stalled"]) this.addEventListener(event, () => (stream.last = event));
      }
      return play.call(this);
    };
  });
/** Waits until the stream stands still at one place for a second, then passes the stall deadline on the page's clock. */
async function passStallDeadline(page: import("@playwright/test").Page) {
  let place: number | null = null;
  await expect
    .poll(
      async () => {
        const now = await page.evaluate(() => {
          const { __stream, __audio } = window as unknown as { __stream: { last: string }; __audio?: HTMLAudioElement };
          return __audio && !__audio.paused && ["waiting", "stalled"].includes(__stream.last) ? __audio.currentTime : null;
        });
        const still = now !== null && now === place;
        place = now;
        return still;
      },
      { timeout: 15_000, intervals: [1_000] },
    )
    .toBe(true);
  await page.clock.fastForward(10_000);
}
const audioTime = (page: import("@playwright/test").Page) =>
  page.evaluate(
    () => (window as unknown as { __audio: HTMLMediaElement }).__audio.currentTime,
  );
const serverStream = /\/api\/media\/[^/?]+\?source=server/;
test("a stream that stalls after its first bytes switches to the device copy at the same position (server source choice)", async () => {
  const title = fresh("Restart story stalled stream");
  const profile = await mkdtemp(join(tmpdir(), "sonder-restart-"));
  try {
    let context = await launch(profile);
    const book = await saveOnDevice(context, title, "server");
    await context.close();
    context = await launch(profile);
    await exposeAudio(context);
    await watchStalls(context);
    // The first 2.5 s of audio arrive, then the connection goes silent: no
    // data and no error. The connection check hangs for 3 s, then is refused.
    const firstBytes = 40_000;
    let served = false;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    await context.route(serverStream, async (route) => {
      const headers = route.request().headers();
      if (headers.range === "bytes=0-0") {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        return route.abort("connectionrefused").catch(() => {});
      }
      if (!served) {
        served = true;
        return route.fulfill({
          response: await route.fetch({
            headers: { ...headers, range: `bytes=0-${firstBytes - 1}` },
          }),
        });
      }
      await hold;
      await route.abort().catch(() => {});
    });
    const page = context.pages()[0] || (await context.newPage());
    await page.clock.install();
    await page.goto("/");
    await playKept(page, title);
    await expect(page.locator(".player-dock .playback-source")).not.toHaveText("Device cache");
    await expect(page.locator(".toast")).toHaveCount(0);
    // The stream never errors, so only the stall switches it (10 s, plus the check).
    await passStallDeadline(page);
    await expect(page.locator(".player-dock .playback-source")).toHaveText("Device cache", {
      timeout: 15_000,
    });
    await expect(page.locator(".toast")).toContainText("Server unreachable. Playing the device copy.");
    // The device copy continues where the stream stopped (2.5 s in), not at 0.
    await expect.poll(() => audioTime(page)).toBeGreaterThan(1.5);
    const resumedAt = await audioTime(page);
    await expect.poll(() => audioTime(page)).toBeGreaterThan(resumedAt + 0.5);
    await expect(page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await expect(page.locator(".player-error")).toHaveCount(0);
    expect(await storedChoice(page, book.recordingId)).toBe("server");
    release();
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
test("a stall that clears while the connection check hangs keeps the stream and checks once (server source choice)", async () => {
  const title = fresh("Restart story resumed stream");
  const profile = await mkdtemp(join(tmpdir(), "sonder-restart-"));
  try {
    let context = await launch(profile);
    await saveOnDevice(context, title, "server");
    await context.close();
    context = await launch(profile);
    await exposeAudio(context);
    await watchStalls(context);
    // The first 2.5 s arrive and the next request hangs. When the watchdog
    // checks the connection, that check hangs too, and the stalled request
    // is answered with the rest of the audio while it is still pending.
    const firstBytes = 40_000;
    let served = false;
    let probes = 0;
    let resumeStream!: () => void;
    const resumed = new Promise<void>((resolve) => (resumeStream = resolve));
    let endProbe!: () => void;
    const probeEnd = new Promise<void>((resolve) => (endProbe = resolve));
    await context.route(serverStream, async (route) => {
      const headers = route.request().headers();
      if (headers.range === "bytes=0-0") {
        probes++;
        resumeStream();
        await probeEnd;
        return route.abort("connectionrefused").catch(() => {});
      }
      if (!served) {
        served = true;
        return route.fulfill({
          response: await route.fetch({
            headers: { ...headers, range: `bytes=0-${firstBytes - 1}` },
          }),
        });
      }
      await resumed;
      await route.fulfill({ response: await route.fetch() }).catch(() => {});
    });
    const page = context.pages()[0] || (await context.newPage());
    await page.clock.install();
    await page.goto("/");
    await playKept(page, title);
    await passStallDeadline(page);
    await expect.poll(() => probes).toBe(1);
    await expect.poll(() => audioTime(page)).toBeGreaterThan(3);
    // Not a retrying assertion: pass the 8 s check and the next stall
    // deadline on the page's clock, then look. The stream was never switched
    // and never re-checked.
    await page.clock.runFor(12_000);
    await page.waitForTimeout(1_500);
    expect(probes).toBe(1);
    await expect(page.locator(".toast")).toHaveCount(0);
    await expect(page.locator(".player-dock .playback-source")).not.toHaveText("Device cache");
    await expect(page.locator(".player-error")).toHaveCount(0);
    endProbe();
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
test("the next chapter of an unreachable server plays the device copy without another stream request (server source choice)", async () => {
  const title = fresh("Restart story outage chapters");
  const profile = await mkdtemp(join(tmpdir(), "sonder-restart-"));
  try {
    let context = await launch(profile);
    const book = await saveOnDevice(context, title, "server", 2);
    await context.close();
    context = await launch(profile);
    await exposeAudio(context);
    const requested: string[] = [];
    await context.route(serverStream, (route) => {
      requested.push(new URL(route.request().url()).pathname.split("/").pop()!);
      return route.abort("connectionrefused");
    });
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("/");
    await playKept(page, title);
    await expect(page.locator(".player-dock .playback-source")).toHaveText("Device cache");
    // From here the server answers nothing: the sources request hangs.
    let sourcesHeld = false;
    let releaseSources!: () => void;
    const sourcesHold = new Promise<void>((resolve) => (releaseSources = resolve));
    await context.route(/\/api\/recordings\/[^/]+\/sources/, async (route) => {
      if (!sourcesHeld) return route.continue();
      await sourcesHold;
      await route.abort().catch(() => {});
    });
    sourcesHeld = true;
    const [first, second] = (await (await page.request.get("/api/books")).json()).find(
      (b: { title: string }) => b.title === title,
    ).tracks as { id: string }[];
    expect(requested.length).toBeGreaterThan(0);
    expect(new Set(requested)).toEqual(new Set([first.id]));
    const chapter = page.locator(".player-dock .dock-book small");
    const firstChapter = await chapter.textContent();
    const beforeNext = requested.length;
    // Play out the first chapter: the second one follows on its own.
    await page.evaluate(() => {
      const el = (window as unknown as { __audio: HTMLMediaElement }).__audio;
      el.currentTime = el.duration - 0.5;
    });
    // Prompt, although the sources request never answers.
    await expect(chapter).not.toHaveText(firstChapter!, { timeout: 5_000 });
    await expect(page.locator(".player-dock .playback-source")).toHaveText("Device cache");
    await expect(
      page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".player-error")).toHaveCount(0);
    // Nothing was asked of the unreachable server for the second chapter.
    expect(requested.length).toBe(beforeNext);
    expect(requested).not.toContain(second.id);
    expect(await storedChoice(page, book.recordingId)).toBe("server");
    releaseSources();
    await context.close();
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
