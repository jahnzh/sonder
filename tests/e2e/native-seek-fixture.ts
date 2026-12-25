// A deterministic native bridge for the player smoke: keep a load seek in flight until an external seek wins.
import { expect, type Browser, type Page } from "@playwright/test";

/** The Android app's bridge, held by the test as `__nativeSeekFixture`; with `holdSeeks` a seek's answer never comes. */
export function nativeSeekBridge(holdSeeks: boolean) {
  const w = window as any;
  w.CapacitorCustomPlatform = { name: "android" };
  const listeners = new Map<string, ((status: unknown) => void)[]>();
  const state: any = { src: "", currentTime: 0, duration: 640, paused: true, ended: false,
    seeking: false, readyState: 4, playbackRate: 1, bufferedEnd: 640, seekGeneration: 1 };
  const seeks: number[] = [];
  const loads: { url: string; loadId: string }[] = [];
  // The service outlives a page: what it put aside is there for the next one.
  const left = (): any[] => JSON.parse(sessionStorage.getItem("fixture-left") ?? "[]");
  const setLeft = (kept: any[]) => sessionStorage.setItem("fixture-left", JSON.stringify(kept));
  const waiting: ((answer: unknown) => void)[] = [];
  const emit = (name: string, status: unknown = { ...state }) => {
    for (const listener of listeners.get(name) ?? []) listener(status);
  };
  const methods = (names: string[]) => [
    ...names.map((name) => ({ name, rtype: "promise" })),
    { name: "addListener" }, { name: "removeListener", rtype: "promise" },
  ];
  w.Capacitor = {
    isNativePlatform: () => true,
    PluginHeaders: [
      { name: "SonderAudio", methods: methods(["load", "play", "pause", "seek", "getStatus", "setMetadata", "setPlaybackRate", "getCheckpoint", "clearCheckpoint"]) },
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
      if (method === "getCheckpoint") {
        w.__nativeSeekFixture.checkpointReads++;
        if (w.__nativeSeekFixture.checkpointHangs) return new Promise((resolve) => waiting.push(resolve));
        return Promise.resolve({ checkpoint: w.__nativeSeekFixture.checkpoint, left: left() });
      }
      if (method === "clearCheckpoint") {
        const fixture = w.__nativeSeekFixture, is = (kept: any) => kept?.updatedAt === options.updatedAt && kept.recordingId === options.recordingId;
        if (is(fixture.checkpoint)) fixture.checkpoint = undefined;
        setLeft(left().filter((kept) => !is(kept)));
        return fixture.clearHangs ? new Promise(() => {}) : Promise.resolve({});
      }
      if (method === "load") {
        // The first book of a page puts a place aside that the page did not take, as the plugin does.
        const fixture = w.__nativeSeekFixture;
        if (!loads.length && fixture.checkpoint) { setLeft([...left(), fixture.checkpoint]); fixture.checkpoint = undefined; }
        loads.push({ url: options.url, loadId: options.loadId });
        Object.assign(state, { src: options.url, loadId: options.loadId, currentTime: 0, paused: true, seeking: false });
        setTimeout(() => emit("loadedmetadata"), 50);
      } else if (method === "play") {
        state.paused = false;
        setTimeout(() => emit("playing"), 0);
      } else if (method === "pause") {
        const wasPlaying = !state.paused;
        state.paused = true;
        if (wasPlaying) setTimeout(() => emit("pause"), 0);
      } else if (method === "seek") {
        seeks.push(options.position);
        state.currentTime = options.position;
        state.seeking = true;
        if (!holdSeeks) {
          Object.assign(state, { seeking: false });
          setTimeout(() => emit("seeked", { ...state, seekId: options.seekId }), 0);
          return Promise.resolve({ ...state });
        }
        // The first native command has landed but its callback is delayed.
        return new Promise(() => {});
      } else if (method === "setPlaybackRate") state.playbackRate = options.rate;
      return Promise.resolve({ ...state });
    },
  };
  w.__nativeSeekFixture = {
    seeks, loads,
    // What SonderAudioService does with a key of the headphones: a jump within the file is made there, one past
    // its edge is the page's.
    jump: (seconds: number) => {
      const from = state.currentTime, target = from + seconds;
      if (target < 0 || target >= state.duration) return emit("jump", { ...state, jumpSeconds: seconds });
      Object.assign(state, { currentTime: target, seeking: false, seekGeneration: state.seekGeneration + 1 });
      emit("seeked", { ...state, seekOrigin: "external", jumpedFrom: from });
    },
    /** What the plugin tells the page after a tap on the media notification; false while the page does not listen. */
    tap: (recordingId: string, playing: boolean) => {
      if (!listeners.get("openPlaying")?.length) return false;
      emit("openPlaying", { recordingId, playing });
      return true;
    },
    state,
    /** The place the service keeps after a jump it made itself. */
    checkpoint: undefined, checkpointReads: 0,
    /** The plugin does not answer when it is asked for that place, until `answer` is called; nor when one is cleared. */
    checkpointHangs: false, clearHangs: false,
    /** The answers held back, told as they were before the page opened a book. */
    answer: () => {
      const checkpoint = w.__nativeSeekFixture.checkpoint ?? left().at(-1);
      for (const resolve of waiting.splice(0)) resolve({ checkpoint });
    },
    left,
    staleSameSource: () => emit("seeked", { ...state, loadId: loads[0].loadId,
      currentTime: 30, seekGeneration: 2, seekOrigin: "external" }),
    external: (position: number) => {
      Object.assign(state, { currentTime: position, seeking: false, paused: true, seekGeneration: 2 });
      emit("seeked", { ...state, seekOrigin: "external" });
    },
    stalePreviousSource: () => emit("seeked", { ...state, src: `${location.origin}/old-track`,
      currentTime: 12, seekGeneration: 3, seekOrigin: "external" }),
  };
}

export async function externalSeekDuringLanding(page: Page, browser: Browser, bookId: string, workId: string) {
  const books = await (await page.request.get("/api/books")).json();
  const book = books.find((entry: { id: string }) => entry.id === bookId);
  const initial = await page.request.post("/api/progress", { data: {
    recordingId: book.recordingId, trackId: book.tracks[0].id, position: 160,
    duration: book.tracks[0].duration, updatedAt: Date.now(),
  } });
  expect(initial.ok()).toBe(true);

  // A separate browser context has another device's storage, as the native app does.
  const nativeContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const native = await nativeContext.newPage();
  const writtenPositions: number[] = [];
  native.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/progress") {
      const position = request.postDataJSON()?.position;
      if (typeof position === "number") writtenPositions.push(position);
    }
  });
  await native.addInitScript(nativeSeekBridge, true);

  try {
    await native.goto(`${new URL(page.url()).origin}/#book/${encodeURIComponent(workId)}`);
    await native.getByRole("region", { name: "Book", exact: true }).getByRole("button", { name: "Listen", exact: true }).click();
    await expect.poll(() => native.evaluate(() => (window as any).__nativeSeekFixture?.seeks)).toEqual([160]);
    const now = native.getByRole("dialog", { name: "Now playing", exact: true });
    await now.getByRole("button", { name: "Pause", exact: true }).click();
    const progress = async () => {
      const current = await (await page.request.get("/api/books")).json();
      return current.find((entry: { id: string }) => entry.id === bookId)?.progress?.position;
    };

    // Picking the current Plays from choice reloads the same URL while its landing is held.
    await now.getByRole("button", { name: "Plays from", exact: true }).click();
    await native.getByRole("dialog", { name: "Plays from", exact: true })
      .getByRole("radio", { name: "Automatic", exact: true }).click();
    await expect.poll(() => native.evaluate(() => (window as any).__nativeSeekFixture.seeks)).toEqual([160, 160]);
    const loads = await native.evaluate(() => (window as any).__nativeSeekFixture.loads);
    expect(loads[0].url).toBe(loads[1].url);
    expect(loads[0].loadId).not.toBe(loads[1].loadId);
    const beforeStale = writtenPositions.length;
    await native.evaluate(() => (window as any).__nativeSeekFixture.staleSameSource());
    await expect(now.getByRole("slider", { name: "Seek in audiobook", exact: true })).toHaveValue("160");
    expect(await progress()).toBeCloseTo(160, 0);

    await now.getByRole("button", { name: "Forward 30 seconds", exact: true }).click();
    await expect(now.getByRole("slider", { name: "Seek in audiobook", exact: true })).toHaveValue("190");
    expect(await progress()).toBeCloseTo(160, 0);
    await native.evaluate(() => (window as any).__nativeSeekFixture.external(95));
    await expect.poll(progress).toBeCloseTo(95, 0);
    expect(writtenPositions.slice(beforeStale)).not.toContain(30);
    expect(await native.evaluate(() => (window as any).__nativeSeekFixture.seeks)).toEqual([160, 160]);
    await expect(now.getByRole("slider", { name: "Seek in audiobook", exact: true })).toHaveValue("95");
    await native.evaluate(() => (window as any).__nativeSeekFixture.stalePreviousSource());
    await expect(now.getByRole("slider", { name: "Seek in audiobook", exact: true })).toHaveValue("95");
    expect(await progress()).toBeCloseTo(95, 0);
  } finally {
    await nativeContext.close();
  }
}
