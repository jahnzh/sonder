// @projects firefox, mobile-iphone-slice13, webkit-iphone-now-playing
import { test, expect, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { readerFixture } from "../reader-fixture";
import { listenFace, nowPlaying, openRead, showReadControls } from "./now-playing";
import { playFromLibrary } from "./library-play";
import { tapHead } from "./reader-controls";

// Ask the OS for a free port so this spec never collides with the shared run or another shard.
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

let server: ChildProcess;
let base = "";
// The port can be taken between freePort() closing its probe and the server binding it, so retry on a new port.
test.beforeAll(async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, ["--import", "tsx", "tests/browser-server.ts"], { env: { ...process.env, PLAYWRIGHT_AUTH: "1", APP_PASSWORD: "admin-password", PLAYWRIGHT_PORT: String(port) }, stdio: "ignore" });
    for (let i = 0; i < 100 && server.exitCode === null; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    server.kill();
  }
  throw new Error("Authenticated browser server did not start");
});
test.afterAll(() => { server?.kill(); });
// Settings is a list whose rows open pages (#579): the Settings tab, then the row.
async function openSettingsPage(page: Page, row: string) {
  await page.getByRole("button", { name: "Settings", exact: true }).last().click();
  await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("button", { name: new RegExp(`^${row}\\b`) }).click();
}
// Users › Add user (#580): a dialog with Username and Password and no role field; the account is listed as a User.
async function addUser(page: Page, username: string, password: string) {
  await page.locator("main").getByRole("button", { name: "Add user", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add user", exact: true });
  await expect(dialog.getByLabel("Role")).toHaveCount(0);
  await dialog.getByLabel("Username").fill(username);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.getByRole("button", { name: "Add user", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("main").getByRole("button", { name: `${username} User`, exact: true })).toBeVisible();
}
/**
 * Discover's search for a book both accounts have (one library, #968): its row under "On the server" says
 * "In your library", and the recording row shows for someone who is not the administrator too (#966).
 */
async function findInDiscover(page: Page, title: string) {
  const discover = page.getByRole("region", { name: "Discover", exact: true });
  await discover.getByRole("searchbox", { name: "Search for a book", exact: true }).fill(title);
  await discover.getByRole("searchbox", { name: "Search for a book", exact: true }).press("Enter");
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const result = discover.getByRole("list", { name: "On the server", exact: true }).getByRole("button", { name: new RegExp(`^${escaped} `) });
  await expect(result).toBeVisible();
  await expect(result).toHaveAccessibleName(/ · In your library$/);
  await expect(discover.getByRole("button", { name: /^Search for a recording/ })).toBeVisible();
}
// One library for every account (#968): a new account has the administrator's book. Each account's own stays apart:
// the place in the book and the queue of saves on the device.
test("accounts share the library and keep places and offline queues separate", async ({ page }) => {
  mkdirSync("artifacts", { recursive: true });
  await page.addInitScript(() => sessionStorage.setItem("test-load-count", String(Number(sessionStorage.getItem("test-load-count") || 0) + 1)));
  const bookHeaders: string[] = [];
  await page.route("**/api/books", route => {
    bookHeaders.push(route.request().headers()["x-sonder-user-id"] || "");
    return route.continue();
  });
  await page.goto(base);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.screenshot({ path: "artifacts/users-sign-in.png" });
  await page.getByLabel("Password", { exact: true }).fill("admin-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await openSettingsPage(page, "Users");
  await expect(page.getByRole("heading", { name: "Users", level: 1 })).toBeVisible();
  await expect.poll(() => bookHeaders).toContain("1");
  await addUser(page, "reader", "reader-password");
  await page.screenshot({ path: "artifacts/users-admin-settings.png" });
  const adminBooks = await (await page.request.get(`${base}/api/books`)).json();
  const book = adminBooks.find((b: { inLibrary: boolean; tracks: unknown[] }) => b.inLibrary && b.tracks.length);
  await page.evaluate(({ recordingId, trackId }) => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("sonder");
    request.onsuccess = () => { const tx = request.result.transaction("progress", "readwrite"); tx.objectStore("progress").put({ recordingId, trackId, position: 123, updatedAt: Date.now(), pending: true }); tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); };
  }), { recordingId: book.recordingId, trackId: book.tracks[0].id });
  let mismatches = 0;
  let queueOwner = "";
  await page.route("**/api/progress", route => { mismatches++; queueOwner = route.request().headers()["x-sonder-user-id"]; return route.fulfill({ status: mismatches === 1 ? 409 : 503, contentType: "application/json", body: JSON.stringify(mismatches === 1 ? { code: "user_mismatch", error: "Signed in as a different user." } : { error: "Temporarily unavailable." }) }); });
  const loads = await page.evaluate(() => Number(sessionStorage.getItem("test-load-count")));
  await page.reload();
  await expect.poll(() => mismatches).toBeGreaterThan(0);
  // Post-#21 contract: the session user is still the current user (admin), so
  // the mismatched request fails without a page reload. The old guard always
  // reloaded once, which this test previously pinned (loads + 2); the only load
  // in this flow is now the explicit page.reload() above. Give the absent
  // reload a stability window, then pin the count.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(await page.evaluate(() => Number(sessionStorage.getItem("test-load-count")))).toBe(loads + 1);
  expect(queueOwner).toBe("1");
  await expect.poll(() => page.evaluate((id) => new Promise<boolean>(resolve => { const request = indexedDB.open("sonder"); request.onsuccess = () => { const get = request.result.transaction("progress").objectStore("progress").get(id); get.onsuccess = () => resolve(!!get.result?.pending); }; }), book.recordingId)).toBe(true);
  await page.unroute("**/api/progress");
  // Sign out clears the session then reloads. Wait for that load before filling
  // credentials so we do not type into the still-mounted Settings "Add user"
  // form or race the in-flight reload (which left Settings unreachable).
  await openSettingsPage(page, "Account");
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Sign out" }).click(),
  ]);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Username").fill("reader");
  await page.getByLabel("Password", { exact: true }).fill("reader-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Settings", exact: true }).last()).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).last().click();
  const list = page.getByRole("navigation", { name: "Settings", exact: true });
  await expect(list.getByRole("button", { name: /^Account\b/ })).toBeVisible();
  await expect(list.getByRole("button", { name: /^Users\b/ })).toHaveCount(0);
  // Connections is the administrator's since Hardcover, the one connection a user had, went (#721 part d).
  await expect(list.getByRole("button", { name: /^Connections\b/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "TorBox" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Prowlarr" })).toHaveCount(0);
  await page.screenshot({ path: "artifacts/users-reader-settings.png" });
  const readerBooks = await (await page.request.get(`${base}/api/books`)).json();
  // The administrator's book is in the new account's library too (#968), without the administrator's place in it.
  expect(readerBooks.find((b: { id: string }) => b.id === book.id).inLibrary).toBe(true);
  expect(readerBooks.find((b: { id: string }) => b.id === book.id).progress?.position || 0).not.toBe(123);
  await page.getByRole("button", { name: "Discover", exact: true }).last().click();
  // Discover offers someone who is not the administrator the recording row too (#966).
  await findInDiscover(page, book.title);
  // A legacy reader-local device fault is migrated to shared device storage
  // before automatic playback, so the service worker can see it too.
  await page.evaluate(({ recordingId }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("sonder-user-2");
    open.onsuccess = () => {
      const tx = open.result.transaction("preferences", "readwrite");
      tx.objectStore("preferences").put({ key: `device-fault:${recordingId}`, value: { reason: "wrong-book", note: "" } });
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    };
    open.onerror = () => reject(open.error);
  }), { recordingId: book.recordingId });
  await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button", { name: "Library", exact: true }).click();
  await playFromLibrary(page, book.title);
  await expect.poll(() => page.evaluate((recordingId) => new Promise<boolean>(resolve => {
    const open = indexedDB.open("sonder");
    open.onsuccess = () => {
      const get = open.result.transaction("preferences").objectStore("preferences").get(`device-fault:${recordingId}`);
      get.onsuccess = () => resolve(!!get.result?.value);
    };
  }), book.recordingId)).toBe(true);
});
// Now playing on its Read face (#593): the reader inside Now playing.
async function openReaderPlayer(page: Page) {
  await openRead(page);
  await expect(page.locator(".inline-reader .reader-viewport .prepared-text")).toBeVisible({ timeout: 20000 });
  return nowPlaying(page);
}

async function revealReaderControls(page: Page) {
  await closePlaybackOptions(page);
  const room = page.locator(".inline-reader");
  await expect(room.locator(".reader-viewport .prepared-text")).toBeVisible();
  const topbar = room.locator(".reader-topbar");
  // A tap on the head shows the controls (#932).
  if (await topbar.isHidden()) await tapHead(page, room);
  await expect(topbar).toBeVisible();
}

// Position history is Earlier positions on the Listen face (#593); from Read it is reached by switching to Listen.
async function positionHistoryButton(page: Page) {
  if (!(await listenFace(page).isVisible())) {
    await showReadControls(page);
    await page.locator(".now-playing-screen .reader-topbar").getByRole("radio", { name: "Listen", exact: true }).click();
  }
  await expect(listenFace(page)).toBeVisible();
  return listenFace(page).getByRole("button", { name: "Earlier positions", exact: true });
}

// Back to the Read face.
async function closePlaybackOptions(page: Page) {
  if (await listenFace(page).isVisible()) {
    await listenFace(page).getByRole("radio", { name: "Read", exact: true }).click();
    await expect(page.locator(".inline-reader .reader-viewport .prepared-text")).toBeVisible({ timeout: 20000 });
  }
}

async function openPositionHistory(page: Page) {
  await (await positionHistoryButton(page)).click();
  const historyDialog = page.getByRole("dialog", { name: "Position history", exact: true });
  await expect(historyDialog).toBeVisible();
  return historyDialog;
}

async function restoreLatestHistory(page: Page) {
  const historyDialog = await openPositionHistory(page);
  await historyDialog.locator(".position-history-entry").first().click();
  await expect(historyDialog).toBeHidden();
}

test("one account's position history is not shown to or undoable by another", async ({ page }) => {
  // The entries of a recording in one account's IndexedDB, or null while it has no row or database.
  const stored = (name: string, recordingId: string) => page.evaluate(async ({ name, recordingId }) => {
    const names = name === "other-user"
      ? (await indexedDB.databases()).map((db) => db.name).filter((item) => item?.startsWith("sonder-user-"))
      : [name];
    return Promise.all(names.map((dbName) => new Promise<unknown[] | null>((resolve, reject) => {
      const open = indexedDB.open(dbName!);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("positionHistory")) { db.close(); return resolve(null); }
        const get = db.transaction("positionHistory").objectStore("positionHistory").get(recordingId);
        get.onsuccess = () => { db.close(); resolve(get.result?.entries ?? null); };
        get.onerror = () => reject(get.error);
      };
    })));
  }, { name, recordingId });
  const openNowPlaying = async (title: string) => {
    await playFromLibrary(page, title);
    const pause = page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true });
    await expect(pause).toBeVisible();
    await pause.click();
    return openReaderPlayer(page);
  };
  await page.goto(base);
  await page.getByLabel("Password", { exact: true }).fill("admin-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await openSettingsPage(page, "Users");
  await addUser(page, "historian", "historian-password");
  // Import a dedicated title with an EPUB so the reader-open Now Playing path is covered.
  const audio = readFileSync("server/demo/alice-01.mp3");
  const imported = await page.request.post(`${base}/api/import`, {
    multipart: {
      title: "Historian isolation",
      author: "Jump history QA",
      file0: { name: "Track 1.mp3", mimeType: "audio/mpeg", buffer: audio },
    },
  });
  expect(imported.ok()).toBe(true);
  const { id } = await imported.json();
  const book = (await (await page.request.get(`${base}/api/books`)).json()).find((b: { id: string }) => b.id === id);
  expect(book).toBeTruthy();
  const uploaded = await page.request.post(`${base}/api/ebooks/import?workId=${book.workId}`, {
    multipart: { file: { name: "Companion.epub", mimeType: "application/epub+zip", buffer: await readerFixture() } },
  });
  expect(uploaded.ok()).toBe(true);
  await expect.poll(async () => {
    const ebooks = await (await page.request.get(`${base}/api/ebooks`)).json();
    return ebooks.some((ebook: { workId: string; format: string; available: boolean }) =>
      ebook.workId === book.workId && ebook.format === "epub" && ebook.available);
  }).toBe(true);
  await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button", { name: "Library", exact: true }).click();
  let dialog = await openNowPlaying(book.title);
  await revealReaderControls(page);
  await dialog.getByRole("region", { name: "Player", exact: true }).getByRole("slider", { name: /^Seek in / }).fill("120");
  await expect(await positionHistoryButton(page)).toBeEnabled();
  await closePlaybackOptions(page);
  await expect.poll(async () => (await stored("sonder", book.recordingId))[0]?.length).toBe(1);
  const adminHistory = (await stored("sonder", book.recordingId))[0];
  // With the reader open, the dialog close control sits under the reader chrome.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await openSettingsPage(page, "Account");
  await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Sign out" }).click()]);
  await page.getByLabel("Username").fill("historian");
  await page.getByLabel("Password", { exact: true }).fill("historian-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  // The book the administrator imported is in this account's library too (#968).
  await page.getByRole("navigation", { name: "Main", exact: true }).getByRole("button", { name: "Library", exact: true }).click();
  dialog = await openNowPlaying(book.title);
  // Same recording, other account: empty Position history and no row in either database.
  {
    const historyButton = await positionHistoryButton(page);
    await expect(historyButton).toBeEnabled();
    await historyButton.click();
    await expect(page.getByRole("dialog", { name: "Position history", exact: true }).getByText("No jumps in the last 24 hours")).toBeVisible();
    await page.getByRole("dialog", { name: "Position history", exact: true }).getByRole("button", { name: "Close dialog", exact: true }).click();
  }
  await closePlaybackOptions(page);
  expect((await stored("other-user", book.recordingId)).every((entries) => entries === null)).toBe(true);
  await revealReaderControls(page);
  await dialog.getByRole("region", { name: "Player", exact: true }).getByRole("slider", { name: /^Seek in / }).fill("200");
  await expect(await positionHistoryButton(page)).toBeEnabled();
  await closePlaybackOptions(page);
  await expect.poll(async () => (await stored("other-user", book.recordingId)).filter((entries) => entries).length).toBe(1);
  await restoreLatestHistory(page);
  {
    const historyButton = await positionHistoryButton(page);
    await expect(historyButton).toBeEnabled();
    await historyButton.click();
    await expect(page.getByRole("dialog", { name: "Position history", exact: true }).getByText("No jumps in the last 24 hours")).toBeVisible();
    await page.getByRole("dialog", { name: "Position history", exact: true }).getByRole("button", { name: "Close dialog", exact: true }).click();
  }
  await closePlaybackOptions(page);
  // Undoing here took nothing from the other account's history.
  expect((await stored("sonder", book.recordingId))[0]).toEqual(adminHistory);
});

// The places read for one account say nothing about the next one's (#1088): signed in without a reload, as after a
// session that ended, the second account's mini player holds the book it last played from its first moment.
test("a second account signed in without a reload finds its own last book in the mini player at once", async ({ page }) => {
  const login = async (data: { username?: string; password: string }) =>
    expect((await page.request.post(`${base}/api/auth/login`, { data })).ok()).toBe(true);
  const name = `second-${Date.now()}`;
  await login({ password: "admin-password" });
  const created = await page.request.post(`${base}/api/users`, { data: { username: name, password: "second-password" } });
  expect(created.ok()).toBe(true);
  const database = `sonder-user-${(await created.json()).id}`;
  const ids: string[] = [];
  for (const title of ["Second account one", "Second account two"]) {
    const response = await page.request.post(`${base}/api/import`, {
      multipart: { title, author: "Sonder test", file0: { name: "Track 1.mp3", mimeType: "audio/mpeg", buffer: readFileSync("server/demo/alice-01.mp3") } },
    });
    expect(response.ok()).toBe(true);
    ids.push((await response.json()).id);
  }
  // The device keeps its books in the order of their ids: the last of the two is never the one shown by chance.
  const own = (await (await page.request.get(`${base}/api/books`)).json()).find((b: { id: string }) => b.id === ids.sort().at(-1));
  // This device has the second account's library, and a place in one book that its stored library does not have.
  await login({ username: name, password: "second-password" });
  await page.goto(base);
  await expect.poll(() => page.evaluate(({ database, workId }) => new Promise<boolean>((resolve) => {
    const open = indexedDB.open(database);
    open.onerror = () => resolve(false);
    open.onsuccess = () => {
      const db = open.result;
      if (!["books", "works"].every((store) => db.objectStoreNames.contains(store))) { db.close(); return resolve(false); }
      const tx = db.transaction(["books", "works"]);
      const reads = ["books", "works"].map((store) => tx.objectStore(store).getAll());
      tx.oncomplete = () => { db.close(); resolve(reads.every((read) => read.result.some((row: { workId: string }) => row.workId === workId))); };
    };
  }), { database, workId: own.workId })).toBe(true);
  await page.evaluate(({ database, recordingId, trackId }) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open(database);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("progress", "readwrite");
      tx.objectStore("progress").put({ recordingId, trackId, position: 100, duration: 640, updatedAt: Date.now(), pending: false });
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), { database, recordingId: own.recordingId, trackId: own.tracks[0].id });
  // The administrator has the app open, with the places read, when the session ends.
  // Its page does not open the second account's database first, as this device's last account would.
  await login({ password: "admin-password" });
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("sonder");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("preferences", "readwrite");
      tx.objectStore("preferences").put({ key: "auth", value: { required: true, authenticated: true, user: { id: 1, username: "admin", role: "admin" } } });
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }));
  await page.goto("about:blank");
  await page.goto(base);
  const dock = page.locator(".player-dock .dock-book strong");
  await expect(dock).toBeVisible();
  await page.evaluate(() => {
    const w = window as any;
    w.__sameDocument = true;
    // The next reads of the places on this device are answered only once the test has looked.
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (this: IDBObjectStore, ...args: any[]) {
      const request = (getAll as any).apply(this, args) as IDBRequest;
      const query = args[0];
      if (!w.__hold || (query?.lower ?? query?.query?.lower) !== "reader-position:") return request;
      w.__placesHeld = true;
      let done: ((event: Event) => void) | null = null;
      Object.defineProperty(request, "onsuccess", { get: () => done, set: (handler) => { done = handler; } });
      const wait = () => {
        if (!w.__hold) done?.call(request, { target: request, type: "success", preventDefault() {}, stopPropagation() {} } as unknown as Event);
        else this.get("").onsuccess = wait;
      };
      request.addEventListener("success", wait);
      return request;
    } as typeof getAll;
  });
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(/\/api\/(books|library)(\?|$)/, async (route) => { await held; await route.continue().catch(() => {}); });
  await page.evaluate(() => window.dispatchEvent(new Event("sonder:unauthorized")));
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.evaluate(() => {
    const w = window as any;
    const titles: string[] = (w.__dockTitles = []);
    new MutationObserver(() => {
      const title = document.querySelector(".player-dock .dock-book strong")?.textContent;
      if (title && titles.at(-1) !== title) titles.push(title);
    }).observe(document, { childList: true, subtree: true, characterData: true });
    w.__hold = true;
  });
  await page.getByLabel("Username").fill(name);
  await page.getByLabel("Password", { exact: true }).fill("second-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__placesHeld)).toBe(true);
  await expect(dock).toHaveText(own.title);
  await page.evaluate(() => { (window as any).__hold = false; });
  answer();
  await expect(dock).toHaveText(own.title);
  expect(await page.evaluate(() => (window as any).__dockTitles)).toEqual([own.title]);
  expect(await page.evaluate(() => (window as any).__sameDocument)).toBe(true);
});
