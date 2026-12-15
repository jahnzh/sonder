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
