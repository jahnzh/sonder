// A book kept on this device (#1080): its record outlives a check the device could not make, a lost record comes back
// without a download, and Listen takes the kept copy when the server does not answer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Book, Track } from "../src/types.ts";

globalThis.window = Object.assign(new EventTarget(), { fetch: globalThis.fetch }) as any;
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
const { localDB, validatedDownloads, downloadTrack } = await import("../src/lib.ts");
const { registerOfflineBackend } = await import("../src/offline-backend.ts");
const { playbackInput, NOT_ON_DEVICE } = await import("../src/playback-sources.ts");
const { setNativeAppForTesting } = await import("../src/api-config.ts");

type Row = Parameters<typeof validatedDownloads>[0][number];
const row: Row = { trackId: "t", recordingId: "r", name: "One", size: 1024, storage: "native", mime: "audio/mpeg", completedAt: 1, generation: "g" };
const track = { id: "t", recordingId: "r", title: "One", sourceType: "local", serverAvailable: true } as unknown as Track;
const book = { recordingId: "r", tracks: [track] } as unknown as Book;

/** The device's `downloads` table, holding `rows`. */
function downloads(t: TestContext, ...rows: Row[]) {
  const held = new Map(rows.map((entry) => [entry.trackId, entry]));
  const db = localDB;
  t.mock.method(db, "transaction", async (...args: any[]) => args.at(-1)());
  t.mock.method(db.downloads, "get", async (id: any) => held.get(id));
  t.mock.method(db.downloads, "put", async (entry: any) => void held.set(entry.trackId, entry));
  t.mock.method(db.downloads, "delete", async (id: any) => void held.delete(id));
  t.mock.method(db.downloadParts, "delete", async () => {});
  t.mock.method(db.preferences, "get", async () => undefined);
  t.mock.method(db.preferences, "put", async () => "key");
  return held;
}
/** The app's file storage; `size` answers or throws. */
function storage(t: TestContext, size: () => number | null) {
  const saved: string[] = [];
  registerOfflineBackend({
    audioSize: async () => size(),
    downloadAudio: async ({ trackId }: { trackId: string }) => (saved.push(trackId), { size: 2048, mimeType: "audio/mpeg" }),
  } as any);
  t.after(() => registerOfflineBackend(null));
  return saved;
}

test("only a certain \"no such file\" ends a kept track's record", async (t) => {
  const held = downloads(t, row);
  assert.deepEqual(await validatedDownloads([row]), [row], "the plugin is not there");
  let answer = (): number | null => { throw new Error("The plugin failed."); };
  storage(t, () => answer());
  assert.deepEqual(await validatedDownloads([row]), [row], "the plugin failed");
  answer = () => 1024;
  assert.deepEqual(await validatedDownloads([row]), [row]);
  assert.equal(held.size, 1);
  answer = () => null;
  assert.deepEqual(await validatedDownloads([row]), []);
  assert.equal(held.size, 0);
});

test("a kept file whose record was lost gets it back when the server names its size, and is replaced otherwise", async (t) => {
  const held = downloads(t);
  const saved = storage(t, () => 1024);
  let size = 1024;
  t.mock.method(globalThis, "fetch", async () => new Response("x", { status: 206, headers: { "Content-Range": `bytes 0-0/${size}` } }));
  await downloadTrack(track, new AbortController().signal, () => {});
  assert.deepEqual([held.get("t")?.size, held.get("t")?.storage, saved], [1024, "native", []]);
  held.clear();
  size = 2048;
  await downloadTrack(track, new AbortController().signal, () => {});
  assert.deepEqual([held.get("t")?.size, saved], [2048, ["t"]]);
});

test("Listen takes the kept copy when the server does not answer, and says so without one", async (t) => {
  const held = downloads(t, row);
  setNativeAppForTesting(true);
  t.after(() => setNativeAppForTesting(null));
  // Never answered, but for the caller's own limit.
  t.mock.method(globalThis, "fetch", (_url: any, init: any) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))));
  const started = Date.now();
  assert.equal((await playbackInput(book, track)).first.source, "device");
  assert.ok(Date.now() - started < 4_000);
  held.clear();
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(playbackInput(book, track), { message: NOT_ON_DEVICE });
});
