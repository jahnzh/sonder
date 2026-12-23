import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { preparedFixture } from "../prepared-text-fixture";
import { listenFace } from "./now-playing";
import { launchInstalledProfile } from "./installed-profile";
import { tempDir } from "../temp-dir";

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
    // The app's files, by path with their size; they outlive the page as the phone's do.
    const files = (): Record<string, number> => JSON.parse(localStorage.getItem("test-files") ?? "{}");
    const keepFiles = (next: Record<string, number>) => localStorage.setItem("test-files", JSON.stringify(next));
    const filesystem: Record<string, (options: any) => Promise<unknown>> = {
      stat: async ({ path }) => {
        const size = files()[path];
        if (size === undefined) throw Object.assign(new Error("'stat' failed because file does not exist."), { code: "OS-PLUG-FILE-0008" });
        return { size, type: "file" };
      },
      getUri: async ({ path }) => ({ uri: `file:///data/${path}` }),
      downloadFile: async ({ url, path, headers }) => {
        const response = await fetch(url, { headers });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { size } = await response.blob();
        keepFiles({ ...files(), [path]: size });
        return { path };
      },
      rename: async ({ from, to }) => {
        const { [from]: size, ...rest } = files();
        keepFiles({ ...rest, [to]: size! });
      },
      deleteFile: async ({ path }) => {
        const { [path]: _gone, ...rest } = files();
        keepFiles(rest);
      },
    };
    const audioCalls: { method: string; url?: string }[] = (w.__audioCalls = []);
    const paused = { src: "", currentTime: 0, duration: 0, paused: true, ended: false, seeking: false, readyState: 0, playbackRate: 1 };
    w.Capacitor = {
      isNativePlatform: () => true,
      PluginHeaders: [
        { name: "SonderAudio", methods: methods(["load", "play", "pause", "seek", "getStatus", "setMetadata", "setPlaybackRate"]) },
        { name: "Preferences", methods: methods(["get", "set", "remove"]) },
        { name: "StatusBar", methods: methods(["setStyle", "setBackgroundColor"]) },
        { name: "App", methods: methods(["minimizeApp", "getInfo"]) },
        { name: "Filesystem", methods: methods(["stat", "getUri", "mkdir", "downloadFile", "deleteFile", "rename"]) },
      ],
      nativeCallback: () => Promise.resolve("test-listener"),
      nativePromise: (plugin: string, method: string, options: any = {}) => {
        if (stuckPlugins.includes(plugin)) return new Promise(() => {});
        if (plugin === "Preferences" && method === "get")
          return Promise.resolve({ value: options.key === "sonder-server-origin" ? location.origin : null });
        if (plugin === "Filesystem") return filesystem[method]?.(options) ?? Promise.resolve({});
        if (plugin !== "SonderAudio") return Promise.resolve({});
        audioCalls.push({ method, url: options.url });
        return Promise.resolve({ ...paused, paused: method !== "play" });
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
const libraryShown = (page: Page, timeout = 10_000) => expect(page.getByRole("button", { name: /^About / }).first()).toBeVisible({ timeout });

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

for (const [why, heading] of [["no connection", "No connection"], ["an error of the server", "The library could not be loaded"]] as const)
test(`an account whose library is not on this device says so, and Retry reads it (${why})`, async ({ browser }) => {
  const context = await openedOnce(browser);
  const cleared = await context.newPage();
  // The app's own icon: a page of its origin that runs none of its code.
  await cleared.goto("/icon.svg");
  await cleared.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("sonder");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(["works", "books", "preferences"], "readwrite");
          tx.objectStore("works").clear();
          tx.objectStore("books").clear();
          tx.objectStore("preferences").delete("library-works-tag");
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
  );
  await cleared.close();
  if (why === "no connection") await lose(context, "airplane");
  else await context.route("**/api/library", (route) => route.fulfill({ status: 500, json: { error: "Broken" } }));
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await expect(page.getByText("The server did not answer")).toHaveCount(why === "no connection" ? 1 : 0);
  await expect(page.getByText("No books yet")).toHaveCount(0);
  await context.unrouteAll();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await libraryShown(page);
  await context.close();
});

test("an expired session asks to sign in once the server says so, and nothing stored is lost", async ({ browser }) => {
  const context = await openedOnce(browser);
  await context.route("**/api/auth/status", (route) => route.fulfill({ json: { required: true, authenticated: false, user: null } }));
  const page = await context.newPage();
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  expect(await stored(page, "works")).toBeGreaterThan(0);
  await context.close();
});

test("the library is read again when the server answers, with no word from the browser", async ({ browser }) => {
  const context = await openedOnce(browser);
  // Refused, while the browser reports being online throughout.
  await context.route("**/api/**", (route) => route.abort("connectionrefused"));
  const page = await context.newPage();
  await page.goto("/");
  await libraryShown(page);
  await expect(page.locator(".offline-line")).toBeVisible();
  await context.unroute("**/api/**");
  const answered = (path: string) => page.waitForResponse((response) => new URL(response.url()).pathname === path, { timeout: 15_000 });
  await Promise.all([answered("/api/library"), answered("/api/books")]);
  await expect(page.locator(".offline-line")).toHaveCount(0);
  await context.close();
});

test("the installed web app opens to the stored library on a network that never answers", async () => {
  const profile = tempDir("sonder-offline-start-");
  // A proxy that takes every connection and says nothing: also the service worker's own requests hang.
  const sockets = new Set<Socket>();
  const silent = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  try {
    let context = await launchInstalledProfile(profile);
    let page = context.pages()[0] ?? (await context.newPage());
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await libraryShown(page);
    await expect.poll(() => stored(page, "books")).toBeGreaterThan(0);
    await context.close();
    const { port } = silent.address() as AddressInfo;
    context = await launchInstalledProfile(profile, [`--proxy-server=http://127.0.0.1:${port}`, "--proxy-bypass-list=<-loopback>"]);
    page = context.pages()[0] ?? (await context.newPage());
    await page.goto("/", { waitUntil: "commit", timeout: 6_000 });
    await libraryShown(page, 5_000);
    await context.close();
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
});

for (const network of ["airplane", "silent"] as const) {
  test(`a signed-out device goes to Sign in without an answer from the server (${network})`, async ({ browser }) => {
    const context = await openedOnce(browser);
    const signedOut = await context.newPage();
    await signedOut.goto("/icon.svg");
    // What a refused session and Sign out both leave on the device.
    await signedOut.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("sonder");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction("preferences", "readwrite");
            tx.objectStore("preferences").put({ key: "auth", value: { required: true, authenticated: false } });
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        }),
    );
    await signedOut.close();
    await lose(context, network);
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 13_000 });
    await expect(page.getByLabel("Server URL")).toBeVisible();
    // A sign-in without an answer says so, and not that the password is wrong.
    if (network === "airplane") {
      await page.getByLabel("Password", { exact: true }).fill("a password");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("alert")).toHaveText("No connection. The server did not answer.");
    }
    await context.close();
  });
}

/** A book of its own on the server: an audiobook, or an ebook whose text holds `text`. */
async function importBook(page: Page, kind: "Listen" | "Read") {
  const mark = randomUUID().slice(0, 8);
  const text = `This sentence is read without internet ${mark}.`;
  const response = kind === "Listen"
    ? await page.request.post("/api/import", {
        multipart: { title: `Kept audio ${mark}`, author: "Offline QA", file: { name: "One.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
      })
    : await page.request.post("/api/ebooks/import", {
        multipart: { file: { name: `Kept ${mark}.epub`, mimeType: "application/epub+zip", buffer: await preparedFixture({ chapters: { "one.xhtml": `<h1>Kept text ${mark}</h1><p>${text}</p>` } }) } },
      });
  expect(response.ok()).toBe(true);
  const { id } = (await response.json()) as { id: string };
  const listed = (await (await page.request.get(kind === "Listen" ? "/api/books" : "/api/ebooks")).json()) as { id: string; workId: string }[];
  const { workId } = listed.find((entry) => entry.id === id)!;
  return { workId, text, remove: () => page.request.delete(`/api/works/${encodeURIComponent(workId)}/library`) };
}
const bookPage = (page: Page) => page.getByRole("region", { name: "Book", exact: true });
/** Keeps a book on the device while the server answers; what the app's file storage then holds. */
async function keepBook(context: BrowserContext, workId: string, line: RegExp) {
  const page = await context.newPage();
  await page.goto(`/#book/${encodeURIComponent(workId)}`);
  await bookPage(page).getByRole("switch", { name: "Keep on this device", exact: true }).click();
  await expect(bookPage(page).locator("#book-keep-line")).toHaveText(line, { timeout: 15_000 });
  const files = await heldFiles(page);
  await page.close();
  return files;
}
const heldFiles = (page: Page) => page.evaluate(() => localStorage.getItem("test-files"));
/** A cold start on a book's page, then Listen or Read there. */
async function press(context: BrowserContext, workId: string, action: "Listen" | "Read") {
  const page = await context.newPage();
  await page.goto(`/#book/${encodeURIComponent(workId)}`);
  await bookPage(page).getByRole("button", { name: action, exact: true }).click({ timeout: 8_000 });
  return page;
}

for (const network of ["airplane", "silent"] as const) {
  test(`a kept audiobook plays its file after a cold start (${network})`, async ({ browser, page: server }) => {
    const made = await importBook(server, "Listen");
    const context = await openedOnce(browser);
    const files = await keepBook(context, made.workId, /^Audiobook · /);
    expect(files).toContain("sonder-audio/");
    expect(files).not.toContain(".part");
    await lose(context, network);
    const page = await press(context, made.workId, "Listen");
    await expect(listenFace(page)).toBeVisible({ timeout: 6_000 });
    const calls = () => page.evaluate(() => (window as any).__audioCalls as { method: string; url?: string }[]);
    await expect.poll(async () => (await calls()).filter((c) => c.method === "load" || c.method === "play").map((c) => [c.method, c.url?.replace(/[^/]+$/, "")]))
      .toEqual([["load", "file:///data/sonder-audio/"], ["play", undefined]]);
    await expect(page.locator(".now-playing-error")).toHaveCount(0);
    // Nothing kept was given up while the server did not answer.
    expect(await heldFiles(page)).toBe(files);
    expect(await stored(page, "downloads")).toBe(1);
    await context.close();
    await made.remove();
  });

  test(`a kept audiobook whose record was lost still plays its file (${network})`, async ({ browser, page: server }) => {
    const made = await importBook(server, "Listen");
    const context = await openedOnce(browser);
    const files = await keepBook(context, made.workId, /^Audiobook · /);
    const damaged = await context.newPage();
    await damaged.goto("/icon.svg");
    await damaged.evaluate(() => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("sonder");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction("downloads", "readwrite");
        tx.objectStore("downloads").clear();
        tx.oncomplete = () => (open.result.close(), resolve());
      };
    }));
    await damaged.close();
    await lose(context, network);
    const page = await press(context, made.workId, "Listen");
    await expect(listenFace(page)).toBeVisible({ timeout: 6_000 });
    await expect.poll(() => page.evaluate(() => ((window as any).__audioCalls as { method: string; url?: string }[]).filter((c) => c.method === "load").map((c) => c.url?.replace(/[^/]+$/, ""))))
      .toEqual(["file:///data/sonder-audio/"]);
    expect(await heldFiles(page)).toBe(files);
    await context.close();
    await made.remove();
  });

  test(`a kept ebook opens after a cold start (${network})`, async ({ browser, page: server }) => {
    const made = await importBook(server, "Read");
    const context = await openedOnce(browser);
    await keepBook(context, made.workId, /^Ebook · /);
    await lose(context, network);
    const page = await press(context, made.workId, "Read");
    await expect(page.locator(".reader-room .reader-viewport").getByText(made.text)).toBeVisible({ timeout: 6_000 });
    await context.close();
    await made.remove();
  });

  test(`a book that is not kept says so in Listen and in Read (${network})`, async ({ browser, page: server }) => {
    const [audio, ebook] = await Promise.all([importBook(server, "Listen"), importBook(server, "Read")]);
    const context = await openedOnce(browser);
    await lose(context, network);
    const [listening, reading] = await Promise.all([press(context, audio.workId, "Listen"), press(context, ebook.workId, "Read")]);
    await expect(listening.locator(".now-playing-error")).toHaveText("No connection. This audiobook is not on this device.", { timeout: 14_000 });
    await expect(reading.getByText("No connection. This book is not on this device.")).toBeVisible({ timeout: 14_000 });
    await context.close();
    await Promise.all([audio.remove(), ebook.remove()]);
  });
}
