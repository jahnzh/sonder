// A device copy the browser no longer reads (#1082): which failures are passing, and that nothing is removed for them.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

globalThis.window = Object.assign(new EventTarget(), { fetch: globalThis.fetch }) as any;
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
const { LASTING_MS, bytesReadable, failedAgain, failuresOf, isLasting } = await import("../src/unreadable-copies.ts");
const { COPY_READS_EVENT, checkDeviceCopies, copyUnreadable, downloadTrack, localDB, validatedDownloads } = await import("../src/lib.ts");
const { classifyStop } = await import("../src/keep.ts");
const { deliveryPlan } = await import("../src/delivery-plan.ts");

const copy = { completedAt: 1, generation: "g" };
const HOUR = 60 * 60 * 1000;

test("a copy is lost only after failures at three starts, a day from first to last, with no good read between", () => {
  const at = (...times: number[]) => times.reduce<unknown>((stored, now) => failedAgain(copy, stored, now), undefined) as any;
  assert.equal(isLasting(null), false);
  assert.equal(isLasting(at(0)), false);
  assert.equal(isLasting(at(0, LASTING_MS * 9)), false, "two starts, however far apart");
  assert.equal(isLasting(at(0, 1, 2, 3, 4, HOUR)), false, "many starts in one hour");
  assert.equal(isLasting(at(0, 1, LASTING_MS - 1)), false);
  assert.equal(isLasting(at(0, 1, LASTING_MS)), true);
  assert.equal(isLasting(at(LASTING_MS, LASTING_MS + 1, 0)), false, "a clock set back starts again");
  assert.equal(failuresOf({ completedAt: 2, generation: "new" }, at(0, 1, LASTING_MS)), null, "a copy saved again has none");
  assert.equal(failuresOf(copy, { copy: "g", starts: 3 }), null, "a damaged note counts for nothing");
});

/** A stored file as the browsers give one they lost: its size stands. */
const broken = (how: "gone" | "cut") => ({ size: 4, slice: () => ({ stream: () => new ReadableStream({ start(controller) {
  if (how === "gone") controller.error(Object.assign(new Error("gone"), { name: "NotFoundError" }));
  else controller.close();
} }) }) }) as unknown as Blob;

test("only the bytes tell: a file that is gone or cut short keeps its size", async () => {
  assert.equal(await bytesReadable([new Blob(["test"]), new Blob(["x"])]), true);
  assert.equal(await bytesReadable([new Blob(["test"]), broken("gone")]), false);
  assert.equal(await bytesReadable([broken("cut")]), false);
});

/** The device's tables in memory, over the parts of Dexie's interface the copies use. */
function device(t: TestContext) {
  const rows = { downloads: new Map<string, any>(), downloadParts: new Map<string, any>(), preferences: new Map<string, any>() };
  let chunks: { trackId: string; offset: number; blob: Blob }[] = [];
  let fails = false;
  t.mock.method(localDB, "transaction", async (...args: any[]) => args.at(-1)());
  for (const [name, key] of [["downloads", "trackId"], ["downloadParts", "trackId"], ["preferences", "key"]] as const) {
    const table = (localDB as any)[name], held = rows[name];
    t.mock.method(table, "get", async (id: string) => held.get(id));
    t.mock.method(table, "put", async (row: any) => void held.set(row[key], row));
    t.mock.method(table, "delete", async (id: string) => void held.delete(id));
    t.mock.method(table, "toArray", async () => [...held.values()]);
  }
  t.mock.method(localDB.downloadChunks, "put", async (row: any) => void chunks.push(row));
  t.mock.method(localDB.downloadChunks, "where", () => {
    const of = (...keys: string[]) => ({
      toArray: async () => { if (fails) throw Object.assign(new Error(), { name: "UnknownError" }); return chunks.filter((c) => keys.includes(c.trackId)); },
      count: async () => chunks.filter((c) => keys.includes(c.trackId)).length,
      delete: async () => { chunks = chunks.filter((c) => !keys.includes(c.trackId)); },
    });
    return { equals: of, anyOf: of };
  });
  return { ...rows, chunks: () => chunks, set: (next: typeof chunks) => { chunks = next; }, fail: (on: boolean) => { fails = on; } };
}
const row = { trackId: "t", recordingId: "r", name: "One", size: 4, storage: "chunks" as const, mime: "audio/mpeg", completedAt: 1, generation: "g" };
const track = { id: "t", recordingId: "r", title: "One" } as any;
const age = (d: ReturnType<typeof device>) => {
  const note = d.preferences.get("unreadable-copy:t");
  note.value = { ...note.value, firstAt: note.value.firstAt - LASTING_MS };
};
const save = () => downloadTrack(track, new AbortController().signal, () => {});

test("a passing failure removes nothing, and one good read forgets it", async (t) => {
  const d = device(t);
  d.downloads.set("t", row);
  d.set([{ trackId: "t", offset: 0, blob: new Blob(["test"]) }]);
  let asked = 0;
  t.mock.method(globalThis, "fetch", async () => { asked++; throw new TypeError("Failed to fetch"); });
  d.fail(true);
  assert.equal(await checkDeviceCopies(), false);
  age(d);
  assert.equal(await checkDeviceCopies(), false);
  assert.equal(await copyUnreadable(row), true);
  assert.deepEqual(await validatedDownloads([row]), [row], "still kept");
  await save();
  d.fail(false);
  assert.equal(await checkDeviceCopies(), false);
  assert.equal(await copyUnreadable(row), false);
  d.fail(true);
  assert.equal(await checkDeviceCopies(), false, "counted from the start again");
  assert.deepEqual([d.downloads.size, d.chunks().length, asked], [1, 1, 0]);
});

test("a lasting failure makes the book not complete; the old copy stands until the new one is whole", async (t) => {
  const d = device(t);
  d.downloads.set("t", row);
  d.set([{ trackId: "t", offset: 0, blob: broken("gone") }]);
  await checkDeviceCopies();
  await checkDeviceCopies();
  age(d);
  assert.equal(await checkDeviceCopies(), true);
  assert.deepEqual(await validatedDownloads([row]), []);
  assert.equal(d.downloads.get("t"), row, "its record stands");
  // Two sections: the second is refused at first.
  let refuse = true;
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const start = Number(/bytes=(\d+)/.exec(init.headers.Range)![1]);
    if (start && refuse) return Response.json({ error: "Gone." }, { status: 410 });
    return new Response(start ? "cd" : "ab", { status: 206, headers: { "Content-Range": `bytes ${start}-${start + 1}/4`, "Content-Type": "audio/mpeg" } });
  });
  await assert.rejects(save(), /Gone/);
  assert.equal(d.downloads.get("t"), row);
  assert.deepEqual(d.chunks().map((c) => c.trackId === "t"), [true, false], "the new section is beside the old one");
  refuse = false;
  await save();
  const saved = d.downloads.get("t");
  assert.notEqual(saved.generation, "g");
  assert.deepEqual(d.chunks().map((c) => [c.trackId, c.offset]), [[saved.chunks, 0], [saved.chunks, 2]]);
  assert.equal(d.downloadParts.size, 0);
  assert.equal((await validatedDownloads([saved])).length, 1);
  assert.equal(await copyUnreadable(saved), false);
});

test("a lost copy that reads after all is kept, and what was saved to replace it goes", async (t) => {
  const d = device(t);
  d.downloads.set("t", row);
  d.set([{ trackId: "t", offset: 0, blob: new Blob(["test"]) }, { trackId: "t~n", offset: 0, blob: new Blob(["te"]) }]);
  d.downloadParts.set("t", { trackId: "t", recordingId: "r", loaded: 2, total: 4, mime: "audio/mpeg", version: "v", into: "t~n" });
  d.preferences.set("unreadable-copy:t", { key: "unreadable-copy:t", value: { copy: "g", starts: 3, firstAt: 0, lastAt: LASTING_MS } });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("nothing is downloaded"); });
  await save();
  assert.deepEqual([d.downloads.get("t"), d.chunks().map((c) => c.trackId), d.downloadParts.size, d.preferences.size], [row, ["t"], 0, 0]);
});

/** A copy lost for good that reads again; `answer` gives each section of the new one, "ab" and then "cd". */
function lostCopy(t: TestContext, answer: (start: number) => Promise<void>) {
  const d = device(t);
  d.downloads.set("t", row);
  d.set([{ trackId: "t", offset: 0, blob: broken("gone") }]);
  d.preferences.set("unreadable-copy:t", { key: "unreadable-copy:t", value: { copy: "g", starts: 3, firstAt: 0, lastAt: LASTING_MS } });
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const start = Number(/bytes=(\d+)/.exec(init.headers.Range)![1]);
    await answer(start);
    return new Response(start ? "cd" : "ab", { status: 206, headers: { "Content-Range": `bytes ${start}-${start + 1}/4`, "Content-Type": "audio/mpeg" } });
  });
  const readsAgain = () => d.set(d.chunks().map((c) => (c.trackId === "t" ? { ...c, blob: new Blob(["test"]) } : c)));
  const stands = async () => {
    assert.equal(d.downloads.get("t"), row, "the old record stands");
    assert.deepEqual(d.chunks().map((c) => c.trackId), ["t"], "with its section, and nothing of the new copy");
    assert.equal(d.downloadParts.size, 0);
    assert.deepEqual(await validatedDownloads([row]), [row]);
  };
  return { d, readsAgain, stands };
}
const interrupted = (error: unknown) => classifyStop({ cause: null, error }).state === "interrupted";

test("a good check while the second new section is on its way ends the save, and the old copy stays", async (t) => {
  let asked = 0;
  const { readsAgain, stands } = lostCopy(t, async (start) => {
    asked++;
    if (!start) return;
    readsAgain();
    assert.equal(await checkDeviceCopies(), true);
  });
  await assert.rejects(save(), interrupted);
  assert.equal(asked, 2, "not tried again");
  await stands();
});

test("a good check after the last new section, before the old copy goes, ends the save too", async (t) => {
  const { readsAgain, stands } = lostCopy(t, async () => {});
  // The check runs whole between the transaction of the last section and the one that replaces the old copy.
  let last = false, changed = false;
  t.mock.method(localDB, "transaction", async (...args: any[]) => {
    if (last) {
      last = false;
      readsAgain();
      changed = await checkDeviceCopies();
    }
    return args.at(-1)();
  });
  await assert.rejects(downloadTrack(track, new AbortController().signal, (loaded) => { last = loaded === 4; }), interrupted);
  assert.equal(changed, true);
  await stands();
});

test("a new copy with a section missing never replaces the old one", async (t) => {
  const { d } = lostCopy(t, async (start) => { if (start) d.set(d.chunks().filter((c) => c.trackId === "t")); });
  await assert.rejects(save(), interrupted);
  assert.equal(d.downloads.get("t"), row);
  assert.deepEqual([d.chunks().map((c) => c.trackId), d.downloadParts.size], [["t"], 0], "the next save starts afresh");
});

test("a save that another tab finished first leaves that tab's copy whole", async (t) => {
  let finished: any;
  const { d } = lostCopy(t, async (start) => {
    if (!start) return;
    const { into } = d.downloadParts.get("t");
    finished = { ...row, generation: "other", completedAt: 2, chunks: into };
    d.set([{ trackId: into, offset: 0, blob: new Blob(["ab"]) }, { trackId: into, offset: 2, blob: new Blob(["cd"]) }]);
    d.downloads.set("t", finished);
    d.downloadParts.delete("t");
  });
  await assert.rejects(save(), interrupted);
  assert.deepEqual([d.downloads.get("t"), d.chunks().length], [finished, 2]);
  assert.deepEqual(await validatedDownloads([finished]), [finished]);
});

test("Listen reads a copy whose last check failed once more; a failure there is not counted", async (t) => {
  const { d, readsAgain } = lostCopy(t, async () => {});
  const note = d.preferences.get("unreadable-copy:t");
  let runs = 0;
  const asked = () => void runs++;
  window.addEventListener(COPY_READS_EVENT, asked);
  t.after(() => window.removeEventListener(COPY_READS_EVENT, asked));
  assert.equal(await copyUnreadable(row), true);
  assert.equal(runs, 0);
  assert.equal(d.preferences.get("unreadable-copy:t"), note);
  readsAgain();
  assert.equal(await copyUnreadable(row), false);
  assert.equal(d.preferences.size, 0, "its failures are forgotten");
  assert.equal(runs, 1, "Keep is asked for a run, so the books behind this one are saved");
  assert.equal(await copyUnreadable(row), false);
  assert.equal(runs, 1);
});

test("an incomplete copy saved beside an old one goes with its sections", async (t) => {
  const d = device(t);
  const beside = { ...row, generation: "n", chunks: "t~n" };
  d.downloads.set("t", beside);
  d.set([{ trackId: "t~n", offset: 2, blob: new Blob(["st"]) }]);
  assert.deepEqual(await validatedDownloads([beside]), []);
  assert.deepEqual([d.downloads.size, d.chunks()], [0, []]);
});

test("Automatic streams a book whose copy failed its last check while the server answers, and tries the copy otherwise", () => {
  const facts = { chosen: "auto" as const, deviceFault: undefined, download: row, recentFailure: false, online: true, copyUnreadable: true,
    sources: { recordingId: "r", faults: {}, managedCopies: 1, serverFiles: 1, originalFiles: 0, tracks: [{ id: "t", server: true, original: false }] },
    track: { id: "t", serverAvailable: true, sourceType: "local" as const } };
  const first = (change: object) => { const plan = deliveryPlan({ ...facts, ...change }); return "error" in plan ? plan.error : plan.first.source; };
  assert.equal(first({}), "stream");
  assert.equal(first({ copyUnreadable: false }), "device");
  assert.equal(first({ online: false }), "device");
  assert.equal(first({ recentFailure: true }), "device");
  assert.equal(first({ sources: { ...facts.sources, tracks: [{ id: "t", server: false, original: false }] } }), "device");
});
