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
