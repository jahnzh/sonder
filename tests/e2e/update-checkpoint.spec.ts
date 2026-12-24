// The step before an Android app update (checkpointForUpdate in src/player.tsx) with a book opened without the server's
// answer: the place another device saved stays on the server and the update goes on; a seek on its way still stops it.
// The Android app is a stand-in for its bridge, at an https address (an update asks for one) whose requests this spec
// passes on to the suite's server.
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const APP = "https://sonder.test";
const made: string[] = [];
test.use({ serviceWorkers: "block" });
test.afterEach(async ({ request }) => {
  for (const workId of made.splice(0)) expect((await request.delete(`/api/works/${encodeURIComponent(workId)}/library`)).ok()).toBe(true);
});

async function androidApp(page: Page) {
  const server = test.info().project.use.baseURL!;
  await page.route(`${APP}/**`, async (route) => {
    const headers = route.request().headers();
    // The suite's server has no password and knows no token; the origin is the stand-in's.
    delete headers["authorization"];
    delete headers["origin"];
    await route.fulfill({ response: await route.fetch({ url: route.request().url().replace(APP, server), headers }) }).catch(() => {});
  });
  await page.route(`${APP}/api/app/android/updates/stable`, (route) => route.fulfill({ json: {
    available: true, channel: "stable", packageName: "no.pecori.sonder", versionCode: 2, versionName: "2.0", size: 1000, sha256: "a".repeat(64),
  } }));
  await page.addInitScript(() => {
    const w = window as any;
    w.CapacitorCustomPlatform = { name: "android" };
    const listeners = new Map<string, ((status: unknown) => void)[]>();
    const state: any = { src: "", currentTime: 0, duration: 640, paused: true, ended: false, seeking: false,
      readyState: 4, playbackRate: 1, bufferedEnd: 640, seekGeneration: 1, positionSource: "service" };
    const bridge = { seeks: [] as number[], installs: 0, hold: false };
    w.__bridge = bridge;
    const emit = (name: string, status: unknown) => { for (const listener of listeners.get(name) ?? []) listener(status); };
    const methods = (names: string[]) => [...names.map((name) => ({ name, rtype: "promise" })), { name: "addListener" }, { name: "removeListener", rtype: "promise" }];
    w.Capacitor = {
      isNativePlatform: () => true,
      PluginHeaders: [
        { name: "SonderAudio", methods: methods(["load", "play", "pause", "seek", "getStatus", "setMetadata", "setPlaybackRate",
          "setSleep", "getCheckpoint", "clearCheckpoint", "noteProgress", "installUpdate"]) },
        { name: "Preferences", methods: methods(["get", "set", "remove"]) },
        { name: "StatusBar", methods: methods(["setStyle", "setBackgroundColor"]) },
        { name: "App", methods: methods(["minimizeApp", "getInfo"]) },
        { name: "Filesystem", methods: methods(["stat", "getUri", "mkdir", "downloadFile", "deleteFile"]) },
      ],
      nativeCallback: (plugin: string, method: string, options: { eventName: string }, callback: (status: unknown) => void) => {
        if (plugin === "SonderAudio" && method === "addListener")
          listeners.set(options.eventName, [...(listeners.get(options.eventName) ?? []), callback]);
        return Promise.resolve("test-listener");
      },
      nativePromise: (plugin: string, method: string, options: any = {}) => {
        if (plugin === "Preferences" && method === "get")
          return Promise.resolve({ value: ({ "sonder-server-origin": location.origin, "sonder-auth-token": "stand-in" } as any)[options.key] ?? null });
        if (plugin === "App" && method === "getInfo") return Promise.resolve({ id: "no.pecori.sonder", name: "Sonder", version: "1.0", build: "1" });
        if (plugin === "Filesystem" && method === "stat") return Promise.reject(new Error("not kept"));
        if (plugin !== "SonderAudio") return Promise.resolve({});
        if (method === "installUpdate") { bridge.installs++; return Promise.resolve({ status: "installed" }); }
        if (method === "getCheckpoint") return Promise.resolve({});
        if (method === "load") {
          Object.assign(state, { src: options.url, loadId: options.loadId, currentTime: 0, paused: true, seeking: false });
          setTimeout(() => emit("loadedmetadata", { ...state }), 0);
        } else if (method === "pause") state.paused = true;
        else if (method === "seek") {
          bridge.seeks.push(options.position);
          // Held: the seek is on its way and never lands.
          if (bridge.hold) { state.seeking = true; return new Promise(() => {}); }
          state.currentTime = options.position;
          setTimeout(() => emit("seeked", { ...state, seekId: options.seekId }), 0);
        }
        return Promise.resolve({ ...state, ...(method === "seek" ? { seekId: options.seekId } : {}) });
      },
    };
  });
}

test("an app update goes on with a book opened without the server's answer, and the server keeps its newer place", async ({ page }) => {
  const form = new FormData();
  form.append("title", `Update checkpoint ${randomUUID().slice(0, 8)}`);
  form.append("author", "Update QA");
  form.append("file", new Blob([readFileSync("server/demo/alice-01.mp3")], { type: "audio/mpeg" }), "01 Chapter.mp3");
  const imported = await page.request.post("/api/import", { multipart: form });
  expect(imported.ok(), await imported.text()).toBe(true);
  const id = (await imported.json()).id;
  const book = (await (await page.request.get("/api/books")).json()).find((entry: { id: string }) => entry.id === id);
  made.push(book.workId);
  const place = async () => (await (await page.request.get(`/api/progress/${encodeURIComponent(book.recordingId)}`)).json()).progress;
  const save = async (position: number, updatedAt: number) => {
    const saved = await page.request.post("/api/progress", { data: { recordingId: book.recordingId, trackId: book.tracks[0].id, position, duration: 640, updatedAt } });
    expect((await saved.json()).conflict).toBe(false);
  };
  const first = Date.now();
  await save(100, first);
  await androidApp(page);
  // The app has the library with the place at 100 s; another device then saves 400 s, and that read is not answered.
  await page.goto(`${APP}/#book/${encodeURIComponent(book.workId)}`);
  const listen = page.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true });
  await expect(listen).toBeVisible();
  await save(400, first + 1);
  const later = await place();
  await page.route(`${APP}/api/progress/${encodeURIComponent(book.recordingId)}`, () => {});
  await listen.click();
  const now = page.getByRole("dialog", { name: "Now playing", exact: true });
  await expect(now.getByRole("slider", { name: "Seek in audiobook", exact: true })).toHaveValue("100");
  const bridge = () => page.evaluate(() => { const { seeks, installs } = (window as any).__bridge; return { seeks, installs }; });
  await expect.poll(async () => (await bridge()).seeks).toEqual([100]);

  await page.goBack();
  const notice = page.locator(".app-update");
  const update = notice.getByRole("button", { name: "Update app", exact: true });
  await update.click();
  await expect(notice).toContainText("Android accepted the update.");
  expect((await bridge()).installs).toBe(1);
  expect(await place()).toEqual(later);

  // A seek on its way is not taken for that place: the update waits for it.
  await page.evaluate(() => { (window as any).__bridge.hold = true; });
  await page.locator(".player-dock").getByRole("button", { name: "Forward 30 seconds", exact: true }).click();
  await expect.poll(async () => (await bridge()).seeks).toEqual([100, 130]);
  await update.click();
  await expect(notice).toContainText(/playback position/i);
  expect((await bridge()).installs).toBe(1);
  expect(await place()).toEqual(later);
});
