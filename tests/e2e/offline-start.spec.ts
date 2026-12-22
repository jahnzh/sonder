import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";

// The start of the app without internet (#1080). Two networks: "airplane", where the browser knows it is offline and
// every request fails at once, and "silent", where it reports being online and a request is never answered.

type Network = "airplane" | "silent";

/** The Android app's bridge, as far as the start needs it. `stuck` names plugins whose calls never answer. */
async function asAndroidApp(context: BrowserContext, stuck: string[] = []) {
  await context.addInitScript((stuckPlugins: string[]) => {
    const w = window as any;
    w.CapacitorCustomPlatform = { name: "android" };
    const methods = (names: string[]) => [
      ...names.map((name) => ({ name, rtype: "promise" })),
      { name: "addListener" }, { name: "removeListener", rtype: "promise" },
    ];
    const paused = { src: "", currentTime: 0, duration: 0, paused: true, ended: false, seeking: false, readyState: 0, playbackRate: 1 };
    w.Capacitor = {
      isNativePlatform: () => true,
      PluginHeaders: [
        { name: "SonderAudio", methods: methods(["load", "play", "pause", "seek", "getStatus", "setMetadata", "setPlaybackRate"]) },
        { name: "Preferences", methods: methods(["get", "set", "remove"]) },
        { name: "StatusBar", methods: methods(["setStyle", "setBackgroundColor"]) },
        { name: "App", methods: methods(["minimizeApp", "getInfo"]) },
        { name: "Filesystem", methods: methods(["stat", "getUri", "mkdir", "downloadFile", "deleteFile"]) },
      ],
      nativeCallback: () => Promise.resolve("test-listener"),
      nativePromise: (plugin: string, method: string, options: any = {}) => {
        if (stuckPlugins.includes(plugin)) return new Promise(() => {});
        if (plugin === "Preferences" && method === "get")
          return Promise.resolve({ value: options.key === "sonder-server-origin" ? location.origin : null });
        if (plugin === "Filesystem" && method === "stat") return Promise.reject(new Error("not kept"));
        return Promise.resolve(plugin === "SonderAudio" ? { ...paused } : {});
      },
    };
  }, stuck);
}

/** Every request to the server has no answer; the app's own files still load, as they do from the installed app. */
async function lose(context: BrowserContext, network: Network) {
  if (network === "airplane")
    await context.addInitScript(() => Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false }));
  await context.route("**/api/**", (route) => (network === "airplane" ? route.abort("internetdisconnected") : undefined));
}

/** A device whose app was opened once with a connection, then closed. */
async function openedOnce(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  await asAndroidApp(context);
  const page = await context.newPage();
  await page.goto("/");
  await libraryShown(page);
  // The books and the account are stored too: the player and the next start read them.
  await expect.poll(() => stored(page, "books")).toBeGreaterThan(0);
  await expect.poll(() => stored(page, "works")).toBeGreaterThan(0);
  await page.close();
  return context;
}
const stored = (page: Page, store: string) =>
  page.evaluate(
    (name) =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("sonder");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const count = open.result.transaction(name).objectStore(name).count();
          count.onsuccess = () => {
            open.result.close();
            resolve(count.result);
          };
        };
      }),
    store,
  );
const libraryShown = (page: Page, timeout = 10_000) => expect(page.locator(".library-tile-open").first()).toBeVisible({ timeout });

for (const network of ["airplane", "silent"] as const) {
  test(`the Android app opens to the stored library (${network})`, async ({ browser }) => {
    const context = await openedOnce(browser);
    await lose(context, network);
    const page = await context.newPage();
    await page.goto("/");
    await libraryShown(page, 4_000);
    await expect(page.getByRole("heading", { name: "Sign in" })).toHaveCount(0);
    await context.close();
  });
}

test("the Android app opens in airplane mode when native plugins do not answer", async ({ browser }) => {
  const context = await openedOnce(browser);
  await asAndroidApp(context, ["Preferences", "StatusBar", "App"]);
  await lose(context, "airplane");
  const page = await context.newPage();
  await page.goto("/");
  await libraryShown(page, 8_000);
  await context.close();
});

for (const network of ["airplane", "silent"] as const) {
  test(`with nothing stored the start says so and Retry opens the app once the server answers (${network})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
    await asAndroidApp(context);
    await lose(context, network);
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "No connection" })).toBeVisible({ timeout: 13_000 });
    await expect(page.getByText("no library is stored on this device")).toBeVisible();
    await context.unroute("**/api/**");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await libraryShown(page);
    await context.close();
  });
}
