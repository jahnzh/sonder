import { test } from "node:test";
import assert from "node:assert/strict";
import type { Book, Track } from "../src/types.ts";

const events = new EventTarget();
globalThis.window = Object.assign(events, { fetch: globalThis.fetch }) as any;
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
const { localDB } = await import("../src/lib.ts");
const { warmNextSources, getRecordingSources } = await import("../src/playback-sources.ts");

test("a boundary consumes one matching fresh source check, ignoring old, changed and other files", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100 });
  const book = { recordingId: "recording" } as Book;
  const next = { id: "next" } as Track;
  t.mock.method(localDB.downloads, "get", async () => undefined);
  t.mock.method(localDB.preferences, "put", async () => "key");
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return Response.json({ recordingId: "recording", serverFiles: calls.length });
  });
  const play = (track = next) => getRecordingSources(book, undefined, track);
  warmNextSources(book, next);
  warmNextSources(book, next);
  assert.equal((await play()).serverFiles, 1);
  assert.equal((await play()).serverFiles, 2);
  warmNextSources(book, next);
  events.dispatchEvent(new Event("sonder:downloads-changed"));
  assert.equal((await play()).serverFiles, 4);
  warmNextSources(book, next);
  t.mock.timers.tick(4100);
  assert.equal((await play()).serverFiles, 6);
  warmNextSources(book, next);
  assert.equal((await play({ id: "elsewhere" } as Track)).serverFiles, 8);
  assert.ok(calls.every((url) => url === "/api/recordings/recording/sources"));
});

test("part warming requires stable playback on an unmetered connection", async () => {
  const { stablePlayback, mayWarmText } = await import("../src/playback-warming.ts");
  assert.equal(mayWarmText({ onLine: true }), true);
  assert.equal(mayWarmText({ onLine: false }), false);
  for (const connection of [{ metered: true }, { saveData: true }, { type: "cellular" }, { effectiveType: "2g" }])
    assert.equal(mayWarmText({ onLine: true, connection }), false);
  assert.equal(stablePlayback(22, 24), true);
  for (const now of [11, 22, 56]) assert.equal(stablePlayback(22, now), false);
});

test("do not warm the next file across a sleep stop", async () => {
  const { continuesAtBoundary } = await import("../src/playback-warming.ts");
  assert.equal(continuesAtBoundary(null, false, 100), true);
  assert.equal(continuesAtBoundary({ kind: "clock", deadline: 100 }, true, 100), false);
  assert.equal(continuesAtBoundary({ kind: "clock", deadline: 101 }, false, 100), true);
  assert.equal(continuesAtBoundary({ kind: "chapter", stopAt: 10 }, true, 100), false);
  assert.equal(continuesAtBoundary({ kind: "chapter", stopAt: null }, false, 100), false);
  assert.equal(continuesAtBoundary({ kind: "chapter", stopAt: null }, true, 100), true);
});

test("a changed selection cancels the pending outside-work lookup before it can warm the old edition", async (t) => {
  const { warmPlaybackReading } = await import("../src/reading.ts");
  const requests: string[] = [];
  let release!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    if (url.includes("/works/")) {
      await delay;
      return Response.json({ ebooks: [{ id: "previous", available: true, format: "epub" }] });
    }
    if (url.endsWith("/prepared")) return Response.json({ key: "0123456789abcdef", parts: [], sections: [], sentences: 0, fingerprint: "f" });
    return Response.json({ jobs: [] });
  });
  const target = { workId: "book", recordingId: "audio", selected: undefined, choice: null, trackId: "track", position: () => 22 };
  const cancel = warmPlaybackReading(target);
  cancel();
  const stop = warmPlaybackReading({ ...target, selected: "current" });
  release();
  await new Promise((resolve) => setImmediate(resolve));
  stop();
  assert.deepEqual(requests.sort(), ["/api/alignments?ebookId=current&summary=1", "/api/reader/current/prepared", "/api/works/book"]);
});
