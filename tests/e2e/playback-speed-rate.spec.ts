// @projects firefox, mobile-iphone-slice13, webkit-iphone-now-playing
import { test, expect, type Page } from "@playwright/test";
import { showControls } from "./reader-bands";
import { listenFace, openListen, openRead } from "./now-playing";
import { readFileSync } from "node:fs";
import { readerFixture } from "../reader-fixture";
import { installReaderWaitBudget, READER_WAIT_MS, timedWait } from "./timing";
import { playFromLibrary } from "./library-play";
// The service worker is blocked: every request of a test reaches the suite's server as the test makes it.
test.use({ serviceWorkers: "block" });
installReaderWaitBudget(test);
const imported: string[] = [];
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
  while (imported.length) await page.request.delete(`/api/library/${imported.pop()}`);
});
async function importBook(page: Page, title: string) {
  const response = await page.request.post("/api/import", {
    multipart: {
      title,
      author: "Speed QA",
      file: {
        name: "Narration.mp3",
        mimeType: "audio/mpeg",
        buffer: readFileSync("server/demo/alice-01.mp3"),
      },
    },
  });
  expect(response.ok()).toBe(true);
  const { id } = await response.json();
  imported.push(id);
  return (await (await page.request.get("/api/books")).json()).find(
    (book: { id: string }) => book.id === id,
  );
}
/** Records every Media Session position state the page reports, and the app's audio element. */
async function instrument(page: Page) {
  await page.addInitScript(() => {
    const audio: HTMLAudioElement[] = [];
    (window as any).__speedAudio = audio;
    const NativeAudio = window.Audio;
    window.Audio = class extends NativeAudio {
      constructor(src?: string) {
        super(src);
        audio.push(this);
      }
    };
    const states: MediaPositionState[] = [];
    (window as any).__positionStates = states;
    if ("mediaSession" in navigator && navigator.mediaSession.setPositionState) {
      const native = navigator.mediaSession.setPositionState.bind(navigator.mediaSession);
      // On the prototype: WebKit does not keep a function set on the navigator.mediaSession object itself.
      MediaSession.prototype.setPositionState = (state?: MediaPositionState) => {
        if (state) states.push({ ...state });
        native(state);
      };
    }
  });
}
const audioRate = (page: Page) =>
  page.evaluate(
    () => ((window as any).__speedAudio as HTMLAudioElement[]).find((a) => !!a.src)!.playbackRate,
  );
const positionStates = (page: Page) =>
  page.evaluate(() => (window as any).__positionStates as MediaPositionState[]);
function seconds(text: string) {
  return text
    .replace("−", "")
    .split(":")
    .reduce((total, part) => total * 60 + Number(part), 0);
}
test("lock-screen position state carries the real rate, the chapter list shows time left at it, and Use default returns to the default", async ({
  page,
}, testInfo) => {
  const title = `Speed rate QA ${testInfo.repeatEachIndex}`;
  await importBook(page, title);
  const saved = (await (await page.request.get("/api/appearance")).json()).playback.speed;
  const defaultSpeed = String(Number((saved ?? 1).toFixed(2)));
  await instrument(page);
  await page.goto("/");
  await playFromLibrary(page, title);
  await expect(
    page.locator(".player-dock").getByRole("button", { name: "Pause", exact: true }),
  ).toBeVisible();
  // The Speed row on Now playing's Listen face (#593): a Stepper, and Use default while the recording has its own.
  await openListen(page);
  const listen = listenFace(page);
  const speed = listen.getByRole("spinbutton", { name: "Playback speed", exact: true });
  const useDefault = listen.getByRole("button", { name: /^Use default/ });
  await expect(speed).toHaveText(`${defaultSpeed}×`);
  // Until the speed is changed, the recording follows the default.
  await expect(useDefault).toHaveCount(0);
  // 2.35×: End (3×), Page Down (ten steps of 0.05) and three steps down.
  await speed.focus();
  await page.keyboard.press("End");
  await page.keyboard.press("PageDown");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  await expect(speed).toHaveText("2.35×");
  await expect(useDefault).toHaveCount(1);
  await expect.poll(() => audioRate(page)).toBe(2.35);
  // The rate change itself is reported (ratechange), not only the next time update.
  await expect.poll(async () => (await positionStates(page)).at(-1)?.playbackRate).toBe(2.35);
  // Every later position update keeps reporting the real rate while the position moves.
  const before = (await positionStates(page)).length;
  await expect.poll(async () => (await positionStates(page)).length, { timeout: 15000 }).toBeGreaterThan(before + 3);
  const later = (await positionStates(page)).slice(before);
  expect(later.every((state) => state.playbackRate === 2.35)).toBe(true);
  expect(later.at(-1)!.position).toBeGreaterThan(later[0].position!);
  await listen.getByRole("button", { name: "Slower", exact: true }).click();
  await expect(speed).toHaveText("2.3×");
  await expect.poll(async () => (await positionStates(page)).at(-1)?.playbackRate).toBe(2.3);
  // The current chapter's time left is at 2.3×; the length the book holds is the real one. The Book page has no
  // chapter list (#532): the Chapters page opened from Listen lists the recording's chapters.
  await listen.getByRole("button", { name: /^Chapters\b/ }).click();
  const current = page.getByRole("list", { name: "Chapters", exact: true }).locator('button[aria-current="true"] .reader-pages-chapter-value');
  await expect(current).toHaveAttribute("title", "Left in chapter at 2.3×");
  const { duration, position } = await page.evaluate(() => {
    const audio = ((window as any).__speedAudio as HTMLAudioElement[]).find((a) => !!a.src)!;
    return { duration: audio.duration, position: audio.currentTime };
  });
  expect(Math.abs(seconds(((await current.textContent()) ?? "").replace(" left", "")) - (duration - position) / 2.3)).toBeLessThan(5);
  await page.goBack();
  await expect(listen).toBeVisible();
  // Use default drops the recording's own speed, also after a reload.
  await listen.getByRole("button", { name: `Use default · ${defaultSpeed}×`, exact: true }).click();
  await expect(speed).toHaveText(`${defaultSpeed}×`);
  await expect(useDefault).toHaveCount(0);
  await expect.poll(() => audioRate(page)).toBe(Number(defaultSpeed));
  await expect.poll(async () => (await positionStates(page)).at(-1)?.playbackRate).toBe(Number(defaultSpeed));
  await page.reload();
  // The address names Listen (#593), so the reload shows it again.
  await expect(listen).toBeVisible();
  await expect(speed).toHaveText(`${defaultSpeed}×`);
  await expect(useDefault).toHaveCount(0);
});
// One long chapter: the fixture worker gives each sentence 2 s of narration, so at 3× a new
// sentence starts every 0.67 s and the page has to turn several times.
const longChapter = Array.from(
  { length: 6 },
  (_, block) =>
    `<p>${Array.from(
      { length: 6 },
      (_, line) => `Sentence ${block * 6 + line + 1} of the fast chapter keeps the reader moving along at speed.`,
    ).join(" ")}</p>`,
).join("");
test("at 3× the follow highlight stays within one sentence of the audio and the page keeps it in view", async ({
  page,
}, testInfo) => {
  const book = await importBook(page, `Fast follow QA ${testInfo.repeatEachIndex}`);
  const uploaded = await page.request.post(`/api/ebooks/import?workId=${book.workId}`, {
    multipart: {
      file: {
        name: "Fast.epub",
        mimeType: "application/epub+zip",
        buffer: await readerFixture({ bodies: [longChapter, "<p>The short second chapter ends here.</p>"] }),
      },
    },
  });
  expect(uploaded.ok()).toBe(true);
  const ebook = (await uploaded.json()).id;
  const manifest = await (await page.request.get(`/api/reader/${ebook}`)).json();
  const created = await page.request.post("/api/alignments", {
    data: {
      ebookId: ebook,
      recordingId: book.recordingId,
      pairings: manifest.sections.map((section: any) => ({
        section: section.index,
        trackId: book.tracks[0].id,
        start: section.index * 150,
        duration: 140,
      })),
    },
  });
  expect(created.ok()).toBe(true);
  await expect
    .poll(async () => (await (await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs[0]?.sectionsDone.length, { timeout: 15000 })
    .toBe(manifest.sections.length);
  const jobs = (await (await page.request.get(`/api/alignments?ebookId=${ebook}`)).json()).jobs;
  const map = await (await page.request.get(`/api/alignments/${jobs[0].id}/map`)).json();
  const intervals: { start: number; end: number; paragraphId: string }[] = map.intervals.filter(
    (interval: any) => interval.paragraphId.startsWith("0:"),
  );
  expect(intervals.length).toBeGreaterThanOrEqual(30);
  const order = intervals.map((interval) => interval.paragraphId);
  const appearance = await (await page.request.get("/api/appearance")).json();
  await page.request.put("/api/appearance", {
    data: { ...appearance, reader: { ...appearance.reader, mode: "paginated", display: "book" } },
  });
  try {
    const start = intervals[0];
    const response = await page.request.post("/api/progress", {
      data: {
        recordingId: book.recordingId,
        trackId: book.tracks[0].id,
        position: start.start + 0.5,
        duration: book.tracks[0].duration,
        updatedAt: Date.now(),
      },
    });
    expect(response.ok()).toBe(true);
    await instrument(page);
    await page.goto("/");
    await openRead(page);
    const reader = page.locator(".inline-reader");
    await timedWait(
      "follow-highlight",
      () => expect(reader).toHaveAttribute("data-current-passage", start.paragraphId, { timeout: READER_WAIT_MS.followHighlight }),
      { testName: test.info().title },
    );
    await expect(reader.locator(".reader-viewport .sonder-follow").first()).toBeVisible();
    // Speed is in the reader's foot row, which shows with the controls (#587).
    await showControls(page, reader);
    // Speed opens its pop-up above its button with its stepper (#589, #890); End is 3×.
    const speed = reader.locator(".reader-player").getByRole("button", { name: /^Speed [\d.]+ times$/ });
    await speed.click();
    await page.getByRole("spinbutton", { name: "Playback speed", exact: true }).press("End");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("group", { name: "Speed", exact: true })).toHaveCount(0);
    await expect(speed).toHaveText("3×");
    await page.getByRole("button", { name: "Play narration", exact: true }).click();
    await expect.poll(() => audioRate(page)).toBe(3);
    // Samples the audio position, the passage the reader follows and the sentence the highlight marks (its elements'
    // `data-s`), all at the same instant, until the narration is past the last sentence of the chapter.
    const end = intervals.at(-1)!.end;
    const samples: { time: number; passage: string | null; marked: string | null; visible: boolean }[] =
      await page.evaluate(async (end) => {
        const out: any[] = [];
        const audio = ((window as any).__speedAudio as HTMLAudioElement[]).find((a) => !!a.src)!;
        // Until the chapter's end, however long a loaded host takes to play it (#834: a fixed 40 s of samples can hold
        // too few sentences there); narration that stands still for 10 s ends it.
        let moved = { time: audio.currentTime, at: Date.now() };
        while (audio.currentTime < end - 1 && Date.now() - moved.at < 10000) {
          if (audio.currentTime !== moved.time) moved = { time: audio.currentTime, at: Date.now() };
          const sample = () => {
            const room = document.querySelector(".inline-reader")!;
            const viewport = room.querySelector(".reader-viewport")!;
            const follow = [...viewport.querySelectorAll(".sonder-follow")];
            const marked = follow[0]?.getAttribute("data-s") ?? null;
            const box = viewport.getBoundingClientRect();
            const rects = follow.flatMap((element) => [...element.getClientRects()]);
            const visible = rects.some(
              (r) => r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1,
            );
            return { time: audio.currentTime, passage: room.getAttribute("data-current-passage"), marked, visible };
          };
          let taken = sample();
          // A page turn shows the new page and marks its sentence two frames later (prepared-view.ts, settle): a sample
          // taken between the two is taken again after a third frame, when the mark must be there.
          if (!taken.visible) {
            for (let frame = 0; frame < 3; frame++) await new Promise((resolve) => requestAnimationFrame(resolve));
            taken = sample();
          }
          out.push(taken);
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        audio.pause();
        return out;
      }, end);
    const at = (time: number) => {
      const index = intervals.findIndex((interval) => time >= interval.start && time < interval.end);
      return index >= 0 ? index : time < intervals[0].start ? 0 : intervals.length - 1;
    };
    const lagging = samples
      .map((sample) => ({
        ...sample,
        expected: order[at(sample.time)],
        shownIndex: sample.marked ? order.indexOf(sample.marked) : -1,
        passageIndex: sample.passage ? order.indexOf(sample.passage) : -1,
        expectedIndex: at(sample.time),
      }))
      .filter(
        (sample) =>
          Math.abs(sample.passageIndex - sample.expectedIndex) > 1 ||
          Math.abs(sample.shownIndex - sample.expectedIndex) > 1 ||
          !sample.visible,
      );
    const exact = samples.filter(
      (sample) => sample.marked === order[at(sample.time)],
    ).length;
    testInfo.annotations.push({
      type: "3x follow",
      description: `${samples.length} samples over ${(samples.at(-1)!.time - samples[0].time).toFixed(1)} s of audio: ${exact} on the sentence at the audio position, ${lagging.length} more than one sentence away or off the page`,
    });
    // The wrong samples come first: they say what the highlight did, where the counts below only say too few.
    expect(lagging).toEqual([]);
    expect(samples.at(-1)!.time, "the narration played to the chapter's end").toBeGreaterThan(end - 5);
    expect(samples.length).toBeGreaterThan(40);
    // The highlight moved through the chapter, not just once.
    expect(new Set(samples.map((sample) => sample.marked)).size).toBeGreaterThanOrEqual(20);
  } finally {
    await page.request.put("/api/appearance", { data: appearance });
  }
});
