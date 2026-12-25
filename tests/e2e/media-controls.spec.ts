// @projects firefox, mobile-iphone-slice13, webkit-iphone-now-playing, mobile-iphone-slice14
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseRange } from "../../server/range";
import { readerFixture } from "../reader-fixture";
import { openListen, openRead } from "./now-playing";
import { playFromLibrary } from "./library-play";
import { skipOnMobile } from "./mobile";
test.use({ serviceWorkers: "block" });
async function instrument(page: Page) {
  await page.addInitScript(() => {
    const audio: HTMLAudioElement[] = [];
    (window as any).__audioElements = audio;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) {
        super(src);
        audio.push(this);
      }
    };
    const handlers: Record<string, any> = {};
    (window as any).__mediaHandlers = handlers;
    if ("mediaSession" in navigator) {
      const native = navigator.mediaSession.setActionHandler.bind(
        navigator.mediaSession,
      );
      // On the prototype: WebKit does not keep a function set on the navigator.mediaSession object itself.
      MediaSession.prototype.setActionHandler = (action, handler) => {
        handlers[action] = handler;
        native(action, handler);
      };
      const states: MediaPositionState[] = [];
      (window as any).__positionStates = states;
      const report = navigator.mediaSession.setPositionState?.bind(navigator.mediaSession);
      if (report)
        MediaSession.prototype.setPositionState = (state?: MediaPositionState) => {
          if (state) states.push({ ...state });
          report(state);
        };
    }
  });
}
async function remote(page: Page, action: string) {
  await page.evaluate(
    (action) => (window as any).__mediaHandlers[action]({ action }),
    action,
  );
}
async function audioPosition(page: Page) {
  return page.evaluate(
    () =>
      ((window as any).__audioElements as HTMLAudioElement[]).find(
        (audio) => !!audio.src,
      )!.currentTime,
  );
}
test("onscreen, lock-screen and headphone commands seek 30 seconds and persist their position", async ({
  page,
}) => {
  await instrument(page);
  await page.goto("/");
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  await expect(
    page
      .locator(".player-dock")
      .getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  await page
    .locator(".player-dock")
    .getByRole("button", { name: "Pause", exact: true })
    .click();
  await expect(
    page.locator(".player-dock").getByLabel("Playback source"),
  ).toHaveText("Host server");
  await page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find(
      (audio) => !!audio.src,
    )!;
    audio.currentTime = 100;
    audio.dispatchEvent(new Event("timeupdate"));
  });
  await remote(page, "nexttrack");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(130, 0);
  await remote(page, "previoustrack");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(100, 0);
  await remote(page, "seekforward");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(130, 0);
  await remote(page, "seekbackward");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(100, 0);
  await page
    .locator(".player-dock")
    .getByRole("button", { name: "Rewind 30 seconds", exact: true })
    .click();
  await expect.poll(() => audioPosition(page)).toBeCloseTo(70, 0);
  await page
    .locator(".player-dock")
    .getByRole("button", { name: "Forward 30 seconds", exact: true })
    .click();
  await expect.poll(() => audioPosition(page)).toBeCloseTo(100, 0);
  await expect
    .poll(async () => {
      const books = await (await page.request.get("/api/books")).json();
      return books.find((book: any) => book.id === "alice").progress.position;
    })
    .toBeCloseTo(100, 0);
  // The lock-screen scrubber gets the position after the remote seeks and the element's real rate.
  const lockScreen = await page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find(
      (audio) => !!audio.src,
    )!;
    return {
      state: ((window as any).__positionStates as MediaPositionState[]).at(-1),
      rate: audio.playbackRate,
    };
  });
  expect(lockScreen.state?.position).toBeCloseTo(100, 0);
  expect(lockScreen.state?.playbackRate).toBe(lockScreen.rate);
  await expect(
    page.getByRole("button", { name: "Next chapter", exact: true }),
  ).toHaveCount(0);
  // No overflow: against the window, which is 393 wide with the iPhone profile (#596).
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
});
test("headphone seeks cross audio files while paused and retain the 30-second offset", async ({
  page,
}) => {
  await instrument(page);
  // Alice's second file is a remote URL that only this test serves, from the demo file. Its progress writes stay in
  // the page: a saved place on alice-1 (or the demo file's length saved as that track's duration) would leave the
  // next test that plays Alice on this server starting a file it cannot load.
  const aliceBefore = (await (await page.request.get("/api/books")).json()).find((book: any) => book.id === "alice");
  await page.route("**/api/progress", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({ json: { progress: route.request().postDataJSON(), conflict: false } });
  });
  const audio = readFileSync("server/demo/alice-01.mp3");
  await page.route("**/api/media/alice-1", (route) => {
    const range = parseRange(route.request().headers()["range"], audio.length);
    if (range === "invalid") return route.fulfill({ status: 416 });
    const start = range?.start || 0,
      end = range?.end ?? audio.length - 1;
    return route.fulfill({
      status: range ? 206 : 200,
      body: audio.subarray(start, end + 1),
      headers: {
        "Content-Type": "audio/mpeg",
        "Accept-Ranges": "bytes",
        "Content-Length": String(end - start + 1),
        ...(range
          ? { "Content-Range": `bytes ${start}-${end}/${audio.length}` }
          : {}),
      },
    });
  });
  await page.route("**/api/books", async (route) => {
    const response = await route.fetch();
    const books = await response.json();
    const alice = books.find((book: any) => book.id === "alice");
    alice.tracks = alice.tracks.slice(0, 2);
    alice.tracks[1].duration = alice.tracks[0].duration;
    await route.fulfill({ response, json: books });
  });
  await page.goto("/");
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  await expect(
    page
      .locator(".player-dock")
      .getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  await page
    .locator(".player-dock")
    .getByRole("button", { name: "Pause", exact: true })
    .click();
  const length = await page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find(
      (audio) => !!audio.src,
    )!;
    audio.currentTime = audio.duration - 10;
    audio.dispatchEvent(new Event("timeupdate"));
    return audio.duration;
  });
  await remote(page, "nexttrack");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          ((window as any).__audioElements as HTMLAudioElement[]).find(
            (audio) => !!audio.src,
          )!.src,
      ),
    )
    .toContain("/api/media/alice-1");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(20, 0);
  expect(
    await page.evaluate(
      () =>
        ((window as any).__audioElements as HTMLAudioElement[]).find(
          (audio) => !!audio.src,
        )!.paused,
    ),
  ).toBe(true);
  await remote(page, "previoustrack");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          ((window as any).__audioElements as HTMLAudioElement[]).find(
            (audio) => !!audio.src,
          )!.src,
      ),
    )
    .toContain("/api/media/alice-0");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(length - 10, 0);
  // page.request does not go through the page's routes, so this reads the server's own record.
  const aliceAfter = (await (await page.request.get("/api/books")).json()).find((book: any) => book.id === "alice");
  expect({ progress: aliceAfter.progress, tracks: aliceAfter.tracks.map((track: any) => track.duration) }).toEqual({
    progress: aliceBefore.progress,
    tracks: aliceBefore.tracks.map((track: any) => track.duration),
  });
});
test("a book that plays on after a jump shows Pause, on the lock screen too, when the browser leaves out `playing`", async ({
  page,
  browserName,
}) => {
  await instrument(page);
  await page.goto("/");
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  const dock = page.locator(".player-dock");
  const button = (name: string) => dock.getByRole("button", { name, exact: true });
  const lockScreen = () => page.evaluate(() => navigator.mediaSession?.playbackState);
  await expect(button("Pause")).toBeVisible();
  await button("Pause").click();
  await expect(button("Play")).toBeVisible();
  // As WebKit does after a jump to a place it has not read yet: the audio plays, and `playing` never comes.
  await page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find((item) => !!item.src)!;
    (window as any).__withheld = 0;
    audio.addEventListener("playing", (event) => {
      (window as any).__withheld++;
      event.stopImmediatePropagation();
    }, true);
  });
  await button("Forward 30 seconds").click();
  // The jump alone moves the time of a paused book: it still shows Play.
  await expect(button("Play")).toBeVisible();
  expect(await lockScreen()).toBe("paused");
  await button("Play").click();
  await expect(button("Pause")).toBeVisible();
  expect(await lockScreen()).toBe("playing");
  // The event was really held back; WebKit may not have sent one at all.
  if (browserName !== "webkit") expect(await page.evaluate(() => (window as any).__withheld)).toBeGreaterThan(0);
  // A pause is a pause: no time update after it brings Pause back.
  await button("Pause").click();
  await expect(button("Play")).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(button("Play")).toBeVisible();
  expect(await lockScreen()).toBe("paused");
});
test("Space toggles playback across views and arrows skip 30 seconds while ignoring inputs, buttons and dialogs", async ({
  page,
}) => {
  skipOnMobile(true, "needs a hardware keyboard (Space and the arrow keys)");
  await instrument(page);
  const paused = () =>
    page.evaluate(
      () =>
        ((window as any).__audioElements as HTMLAudioElement[]).find(
          (audio) => !!audio.src,
        )?.paused ?? true,
    );
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Library", exact: true, level: 1 }),
  ).toBeVisible();
  // Space with no audio loaded does nothing and shows no error.
  await page.keyboard.press(" ");
  expect(await paused()).toBe(true);
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  await expect(
    page
      .locator(".player-dock")
      .getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  // Space on the library pauses and resumes playback.
  await page.keyboard.press(" ");
  await expect(
    page
      .locator(".player-dock")
      .getByRole("button", { name: "Play", exact: true }),
  ).toBeVisible();
  expect(await paused()).toBe(true);
  await page.keyboard.press(" ");
  await expect(
    page
      .locator(".player-dock")
      .getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  expect(await paused()).toBe(false);
  await page.keyboard.press(" ");
  expect(await paused()).toBe(true);
  await page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find(
      (audio) => !!audio.src,
    )!;
    audio.currentTime = 100;
    audio.dispatchEvent(new Event("timeupdate"));
  });
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(130, 0);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(100, 0);
  // Typing in the search box does not toggle playback or seek.
  // The Library's Search opens its field in place of the Title (#577).
  await page.getByRole("button", { name: "Search your library", exact: true }).click();
  const search = page.getByRole("searchbox", {
    name: "Search your library",
    exact: true,
  });
  await search.focus();
  await page.keyboard.type("wonder land");
  await expect(search).toHaveValue("wonder land");
  expect(await paused()).toBe(true);
  await search.fill("");
  // Space on the Book page (#532) toggles playback.
  await page
    .getByRole("button", {
      name: "Open title page for Alice’s Adventures in Wonderland",
      exact: true,
    })
    .click();
  const bookPage = page.getByRole("region", { name: "Book", exact: true });
  await expect(bookPage).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press(" ");
  await expect.poll(paused).toBe(false);
  await page.keyboard.press(" ");
  await expect.poll(paused).toBe(true);
  // On the Audiobook page (#530) Space toggles playback, and is ignored while its picker, a dialog of a copy or the
  // note of Report a problem has focus.
  await bookPage.getByRole("button", { name: /^Audiobook / }).click();
  const audiobook = page.getByRole("region", { name: "Audiobook", exact: true });
  await expect(audiobook).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press(" ");
  await expect.poll(paused).toBe(false);
  await page.keyboard.press(" ");
  await expect.poll(paused).toBe(true);
  // Back to the place the arrows are measured from below: the page played for a moment.
  await page.evaluate(() => {
    const audio = ((window as any).__audioElements as HTMLAudioElement[]).find((item) => !!item.src)!;
    audio.currentTime = 100;
  });
  await expect.poll(() => audioPosition(page)).toBeCloseTo(100, 0);
  await audiobook.getByRole("button", { name: /^Plays from: / }).click();
  const picker = page.getByRole("dialog", { name: "Plays from", exact: true });
  await expect(picker).toBeVisible();
  await page.keyboard.press(" ");
  expect(await paused()).toBe(true);
  await picker.getByRole("button", { name: "Close dialog", exact: true }).click();
  await audiobook.getByRole("button", { name: /^Original stream / }).click();
  const copy = page.getByRole("dialog", { name: "Original stream", exact: true });
  await expect(copy).toBeVisible();
  await page.keyboard.press(" ");
  expect(await paused()).toBe(true);
  await copy.getByRole("button", { name: "Close dialog", exact: true }).click();
  await audiobook.getByRole("button", { name: "Report a problem", exact: true }).click();
  const note = page.getByRole("dialog", { name: "Report a problem", exact: true }).getByRole("textbox", { name: "Note", exact: true });
  await expect(note).toBeFocused();
  await page.keyboard.press(" ");
  await expect(note).toHaveValue(" ");
  expect(await paused()).toBe(true);
  await page.keyboard.press("Escape");
  await expect(note).toBeHidden();
  await page.goBack();
  await expect(audiobook).toBeHidden();
  await expect(bookPage).toBeVisible();
  await bookPage.getByRole("button", { name: "Back to Library", exact: true }).click();
  await expect(bookPage).toBeHidden();
  // Space and arrows work in Now Playing, on its Listen face (#593).
  await openListen(page);
  const nowPlaying = page.getByRole("dialog", {
    name: "Now playing",
    exact: true,
  });
  await expect(nowPlaying).toBeVisible();
  await page.keyboard.press(" ");
  await expect(
    nowPlaying.getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  expect(await paused()).toBe(false);
  await page.keyboard.press(" ");
  await expect(
    nowPlaying.getByRole("button", { name: "Play", exact: true }),
  ).toBeVisible();
  expect(await paused()).toBe(true);
  // The page played for a moment, so the arrows are measured from where it was paused.
  const listenStart = await audioPosition(page);
  expect(listenStart).toBeGreaterThanOrEqual(99.5);
  expect(listenStart).toBeLessThan(115);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(listenStart + 30, 0);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => audioPosition(page)).toBeCloseTo(listenStart, 0);
  await nowPlaying
    .getByRole("button", { name: "Close now playing", exact: true })
    .click();
  await expect(nowPlaying).toBeHidden();
  // Space and arrows also work on Now Playing's Read face in Page mode.
  const readerTitle = `Keyboard reader book ${randomUUID().slice(0, 8)}`;
  const imported = await page.request.post("/api/import", {
    multipart: {
      title: readerTitle,
      author: "Reader QA",
      file: {
        name: "Chapter.mp3",
        mimeType: "audio/mpeg",
        buffer: readFileSync("server/demo/alice-01.mp3"),
      },
    },
  });
  expect(imported.ok()).toBe(true);
  const { id } = await imported.json();
  try {
    const book = (await (await page.request.get("/api/books")).json()).find(
      (b: any) => b.id === id,
    );
    expect(
      (
        await page.request.post(`/api/ebooks/import?workId=${book.workId}`, {
          multipart: {
            file: {
              name: "Companion.epub",
              mimeType: "application/epub+zip",
              buffer: await readerFixture(),
            },
          },
        })
      ).ok(),
    ).toBe(true);
    await page.reload();
    await playFromLibrary(page, readerTitle);
    await page
      .locator(".player-dock")
      .getByRole("button", { name: "Pause", exact: true })
      .click();
    await openRead(page);
    await expect(
      page.locator(".inline-reader .reader-viewport .prepared-text"),
    ).toBeVisible();
    // The face control that switched to Read had focus; the keys act from Now playing itself, as before.
    await nowPlaying.evaluate((element) => (element as HTMLElement).focus());
    await page.keyboard.press(" ");
    await expect(
      nowPlaying.getByRole("button", { name: "Pause narration", exact: true }),
    ).toBeVisible();
    expect(await paused()).toBe(false);
    await page.keyboard.press(" ");
    await expect(
      nowPlaying.getByRole("button", { name: "Play narration", exact: true }),
    ).toBeVisible();
    expect(await paused()).toBe(true);
    const readerStart = await audioPosition(page);
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => audioPosition(page)).toBeCloseTo(readerStart + 30, 0);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(() => audioPosition(page)).toBeCloseTo(readerStart, 0);
  } finally {
    await page.request.delete(`/api/library/${id}`);
  }
});
// Changed by design (spec #586, behaviour 30; #593): the keyboard help no longer opens from Now playing; it is in
// Settings › Playback. Changed by design again (#614): Playback's row opens the Keyboard shortcuts page, not a dialog,
// and the page lists exactly the keys that work.
test("keyboard shortcuts open from Settings as a page, not from Now Playing", async ({ page }) => {
  await instrument(page);
  await page.goto("/");
  await playFromLibrary(page, "Alice’s Adventures in Wonderland");
  await openListen(page);
  await expect(page.getByRole("dialog", { name: "Now playing", exact: true }).getByRole("button", { name: "Keyboard shortcuts" })).toHaveCount(0);
  await page.goto("/#settings/playback");
  await page.locator("main").getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
  await expect(page).toHaveURL(/#settings\/keyboard$/);
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts", exact: true })).toHaveCount(0);
  const keys = page.locator('[data-page="keyboard"]');
  await expect(keys.getByRole("heading", { name: "Keyboard shortcuts", exact: true })).toBeVisible();
  for (const action of ["Play or pause", "Back 30 seconds", "Forward 30 seconds", "Back to narration", "Previous page", "Next page", "Search"])
    await expect(keys.getByText(action, { exact: true })).toBeVisible();
  await expect(keys.locator("kbd")).toHaveText(["Space", "←", "→", "F", "←", "→", "/"]);
  // The reader has one view (ADR 0017): no view switch, no `p` key and no sentence step are listed.
  await expect(keys.getByText(/Page view|Lyrics|Word view|sentence/i)).toHaveCount(0);
  await expect(keys.locator("kbd", { hasText: /^p$|Shift/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to Playback", exact: true }).click();
  await expect(page).toHaveURL(/#settings\/playback$/);
});
test("a dialog without a text field starts on itself, not on a button", async ({ page }) => {
  // The import dialog, the form dialog this test opened, went with the drawer's Add an audiobook (#581; a book's
  // files are imported in its Get sheet). The same rule's other branch: a dialog with no text field takes the focus
  // on its container, so Space does not activate a focused button (components/ui/dialog.tsx). The keyboard help dialog
  // this test then opened is a page since #614: Appearance's Font list is such a dialog.
  await page.goto("/#settings/appearance");
  await page.locator("main").getByRole("button", { name: /^Font\b/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Font", exact: true });
  await expect(dialog).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("role"))).toBe("dialog");
});
