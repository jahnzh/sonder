// A book kept on this device (#1080): its record outlives a check the device could not make, a lost record comes back
// without a download, and Listen takes the kept copy when the server does not answer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Book, Track } from "../src/types.ts";

globalThis.window = Object.assign(new EventTarget(), { fetch: globalThis.fetch }) as any;
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
const { localDB, validatedDownloads, downloadTrack, whileServerAnswers } = await import("../src/lib.ts");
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

test("in the browser too, only a certain \"not there\" ends a kept track's record, and an unreadable copy is not saved over", async (t) => {
  const failed = (name: string) => Object.assign(new Error(name), { name });
  let answer = (): any => { throw failed("InvalidStateError"); };
  t.mock.method(localDB.downloadChunks, "where", () => ({ equals: () => ({ count: async () => answer().length, toArray: async () => answer() }) }));
  Object.defineProperty(navigator, "storage", { configurable: true, value: { getDirectory: async () => answer() } });
  t.after(() => { delete (navigator as any).storage; });
  let asked = 0;
  t.mock.method(globalThis, "fetch", async () => { asked++; throw new TypeError("Failed to fetch"); });
  for (const storage of ["chunks", "opfs"] as const) {
    const copy: Row = { ...row, trackId: `t-${storage}`, storage };
    const held = downloads(t, copy);
    answer = () => { throw failed("InvalidStateError"); };
    assert.deepEqual(await validatedDownloads([copy]), [copy], `${storage}: the read failed`);
    await downloadTrack({ ...track, id: copy.trackId }, new AbortController().signal, () => {});
    assert.deepEqual([held.size, asked], [1, 0], `${storage}: the copy stands`);
    answer = () => { if (storage === "chunks") return []; throw failed("NotFoundError"); };
    assert.deepEqual(await validatedDownloads([copy]), [], `${storage}: certainly not there`);
    assert.equal(held.size, 0);
    t.mock.restoreAll();
    t.mock.method(localDB.downloadChunks, "where", () => ({ equals: () => ({ count: async () => answer().length, toArray: async () => answer() }) }));
    t.mock.method(globalThis, "fetch", async () => { asked++; throw new TypeError("Failed to fetch"); });
  }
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

/**
 * A server that answers `answers` by path and leaves every other request open until the caller gives up; after the
 * function it returns is called, every request fails.
 */
function server(t: TestContext, answers: Record<string, () => Response> = {}) {
  let gone = false;
  t.mock.method(globalThis, "fetch", (url: any, init: any) => {
    if (gone) return Promise.reject(new TypeError("Failed to fetch"));
    const answer = Object.entries(answers).find(([path]) => String(url).endsWith(path))?.[1];
    if (answer) return Promise.resolve(answer());
    return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
  });
  return () => { gone = true; };
}
function asApp(t: TestContext) {
  setNativeAppForTesting(true);
  t.after(() => setNativeAppForTesting(null));
}

test("Listen takes the kept copy when the server does not answer, and says so without one", async (t) => {
  const held = downloads(t, row);
  asApp(t);
  const goes = server(t);
  const started = Date.now();
  assert.equal((await playbackInput(book, track)).first.source, "device");
  assert.ok(Date.now() - started < 4_000);
  held.clear();
  goes();
  await assert.rejects(playbackInput(book, track), { message: NOT_ON_DEVICE });
});

test("Listen plays a kept file whose record was lost, or that the device could not check; only a certain no is not on the device", async (t) => {
  downloads(t);
  asApp(t);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  let answer = (): number | null => 1024;
  storage(t, () => answer());
  assert.equal((await playbackInput(book, track)).first.source, "device");
  answer = () => { throw new Error("The plugin failed."); };
  assert.equal((await playbackInput(book, track)).first.source, "device");
  answer = () => null;
  await assert.rejects(playbackInput(book, track), { message: NOT_ON_DEVICE });
});

test("a track the player holds goes on when the connection is gone", async (t) => {
  downloads(t);
  asApp(t);
  storage(t, () => null);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("Failed to fetch"); });
  assert.ok((await playbackInput(book, track, false, undefined, true)).first);
});

test("a slow answer is waited for while the server answers at all, and given up when it does not", async (t) => {
  let release!: (value: string) => void;
  const slow = () => new Promise<string>((resolve) => { release = resolve; });
  let checks = 0;
  const goes = server(t, { "/api/health": () => {
    if (++checks === 3) release("the sources");
    return Response.json({ ok: true });
  } });
  assert.equal(await whileServerAnswers(slow, 10), "the sources");
  assert.equal(checks, 3);
  goes();
  let gaveUp = false;
  await assert.rejects(whileServerAnswers((signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => { gaveUp = true; reject(signal.reason); })), 10), { name: "TimeoutError" });
  assert.equal(gaveUp, true);
  // A request that fails is not waited for.
  await assert.rejects(whileServerAnswers(async () => { throw new TypeError("Failed to fetch"); }), TypeError);
});
