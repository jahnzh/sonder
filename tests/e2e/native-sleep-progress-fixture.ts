import { expect, type Browser, type Page } from "@playwright/test";

// The backend keeps the UI's requested place while a native seek is in flight. The
// service can stop at a different place before the seek's response reaches the web view.
export async function sleepDuringPendingSeek(page: Page, browser: Browser, id: string) {
  const book = (await (await page.request.get("/api/books")).json()).find((b: { id: string }) => b.id === id);
  expect(book).toBeTruthy();
  const initial = await page.request.post("/api/progress", { data: {
    recordingId: book.recordingId, trackId: book.tracks[0].id,
    position: 40, duration: book.tracks[0].duration,
    updatedAt: Math.max(Date.now(), (book.progress?.updatedAt ?? 0) + 1),
  } });
  expect(initial.ok()).toBe(true);

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const native = await context.newPage();
  await native.addInitScript(() => {
    const w = window as any;
    const key = "native-sleep-test-checkpoint";
    w.CapacitorCustomPlatform = { name: "android" };
    const listeners = new Map<string, ((status: unknown) => void)[]>();
    const state: any = { src: "", currentTime: 0, duration: 640, paused: true, ended: false,
      seeking: false, readyState: 4, playbackRate: 1, bufferedEnd: 640, seekGeneration: 7 };
    let context: any = null, sleepId: string | undefined, holdSeek = false;
    const held: number[] = [];
    const emit = (name: string, status: unknown) => {
      for (const listener of listeners.get(name) ?? []) listener(status);
    };
    const methods = (names: string[]) => [
      ...names.map((name) => ({ name, rtype: "promise" })),
      { name: "addListener" }, { name: "removeListener", rtype: "promise" },
    ];
    w.Capacitor = {
      isNativePlatform: () => true,
      PluginHeaders: [
        { name: "SonderAudio", methods: methods(["load", "play", "pause", "seek", "getStatus", "setMetadata",
          "setPlaybackRate", "setSleep", "getCheckpoint", "clearCheckpoint", "noteProgress"]) },
        { name: "Preferences", methods: methods(["get", "set", "remove"]) },
        { name: "StatusBar", methods: methods(["setStyle", "setBackgroundColor"]) },
        { name: "App", methods: methods(["minimizeApp"]) },
        { name: "Filesystem", methods: methods(["stat", "getUri", "mkdir", "downloadFile", "deleteFile"]) },
      ],
      nativeCallback: (plugin: string, method: string, options: { eventName: string }, callback: (status: unknown) => void) => {
        if (plugin === "SonderAudio" && method === "addListener") {
          const registered = listeners.get(options.eventName) ?? [];
          registered.push(callback);
          listeners.set(options.eventName, registered);
        }
        return Promise.resolve("test-listener");
      },
      nativePromise: (plugin: string, method: string, options: any = {}) => {
        if (plugin === "Preferences" && method === "get")
          return Promise.resolve({ value: options.key === "sonder-server-origin" ? location.origin : null });
        if (plugin === "Filesystem" && method === "stat") return Promise.reject(new Error("not kept"));
        if (plugin !== "SonderAudio") return Promise.resolve({});
        if (method === "load") {
          context = options.checkpoint;
          Object.assign(state, { src: options.url, loadId: options.loadId, currentTime: options.position ?? 0,
            paused: true, seeking: false });
          setTimeout(() => emit("loadedmetadata", { ...state }), 0);
        } else if (method === "play") {
          state.paused = false;
          setTimeout(() => emit("playing", { ...state }), 0);
        } else if (method === "pause") {
          const wasPlaying = !state.paused;
          state.paused = true;
          if (wasPlaying) setTimeout(() => emit("pause", { ...state }), 0);
        } else if (method === "seek") {
          if (holdSeek) { held.push(options.position); return new Promise(() => {}); }
          state.currentTime = options.position;
          state.seeking = false;
          setTimeout(() => emit("seeked", { ...state, seekId: options.seekId }), 0);
        } else if (method === "setSleep") {
          sleepId = options.sleepId;
        } else if (method === "noteProgress" && context) {
          context.updatedAt = Math.max(context.updatedAt, options.updatedAt);
        } else if (method === "getCheckpoint") {
          return Promise.resolve({ checkpoint: JSON.parse(localStorage.getItem(key) || "null") });
        } else if (method === "clearCheckpoint") {
          localStorage.removeItem(key);
        } else if (method === "setPlaybackRate") state.playbackRate = options.rate;
        return Promise.resolve({ ...state, ...(method === "seek" ? { seekId: options.seekId } : {}) });
      },
    };
    w.__sleepSeek = {
      held,
      hold: () => { holdSeek = true; state.currentTime = 50; },
      stop: () => {
        if (!context || !sleepId) throw new Error("sleep context was not armed");
        const checkpoint = { ...context, position: 50, duration: 640,
          updatedAt: Math.max(Date.now(), context.updatedAt + 1) };
        localStorage.setItem(key, JSON.stringify(checkpoint));
        state.paused = true;
        emit("pause", { ...state });
        emit("sleepended", { sleepId });
        return checkpoint;
      },
    };
  });

  const saved = async () => (await (await page.request.get("/api/books")).json())
    .find((b: { id: string }) => b.id === id)?.progress;
  try {
    await native.goto(`${new URL(page.url()).origin}/#book/${encodeURIComponent(book.workId)}`);
    await native.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
    const now = native.getByRole("dialog", { name: "Now playing", exact: true });
    const slider = now.getByRole("slider", { name: "Seek in audiobook", exact: true });
    await expect(slider).toHaveValue("40");
    await now.getByRole("button", { name: "Sleep timer Off", exact: true }).click();
    await native.getByRole("dialog", { name: "Sleep timer", exact: true })
      .getByRole("radio", { name: "End of chapter", exact: true }).click();
    await native.evaluate(() => (window as any).__sleepSeek.hold());
    await slider.fill("190");
    await expect.poll(() => native.evaluate(() => (window as any).__sleepSeek.held)).toEqual([190]);
    const checkpoint = await native.evaluate(() => (window as any).__sleepSeek.stop());
    await expect(now.getByRole("button", { name: "Sleep timer Off", exact: true })).toBeVisible();
    await native.evaluate(() => window.dispatchEvent(new Event("pagehide")));

    // A read transaction follows any writes the pause and pagehide handlers started.
    const local = await native.evaluate(async (recordingId) => {
      await Promise.resolve();
      return new Promise<any>((resolve, reject) => {
        const open = indexedDB.open("sonder");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const read = db.transaction("progress").objectStore("progress").get(recordingId);
          read.onerror = () => reject(read.error);
          read.onsuccess = () => { db.close(); resolve(read.result); };
        };
      });
    }, book.recordingId);
    expect(local?.position).not.toBe(190);
    expect(local?.updatedAt ?? 0).toBeLessThan(checkpoint.updatedAt);

    // Restart with the native checkpoint intact, before the delayed seek ever answers.
    await native.goto("about:blank");
    await native.goto(`${new URL(page.url()).origin}/#book/${encodeURIComponent(book.workId)}`);
    await expect.poll(async () => (await saved())?.position).toBe(50);
    await expect.poll(() => native.evaluate(() => localStorage.getItem("native-sleep-test-checkpoint"))).toBeNull();

    // A later, confirmed native seek must still be written while playback is paused.
    await native.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
    const restarted = native.getByRole("dialog", { name: "Now playing", exact: true });
    await restarted.getByRole("button", { name: "Pause", exact: true }).click();
    await restarted.getByRole("slider", { name: "Seek in audiobook", exact: true }).fill("80");
    await expect.poll(async () => (await saved())?.position).toBe(80);
  } finally {
    await context.close();
  }
}
