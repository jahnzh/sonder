// A save that waits for a read of the server's place (saveProgress's second argument, src/lib.ts): nothing sends that
// recording's saves before the read ends, another recording's and another account's go, and it is sent once it ends.
import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

const events = () => Object.assign(new EventTarget(), { fetch: globalThis.fetch });
globalThis.window = events() as any;
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" }) as any;
globalThis.sessionStorage ??= { setItem() {}, getItem: () => null, removeItem() {} } as any;
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
const { localDB, saveProgress, selectUserStorage, syncProgress } = await import("../src/lib.ts");

function deferred() {
  let resolve!: () => void, reject!: (reason: Error) => void;
  const promise = new Promise<void>((done, failed) => { resolve = done; reject = failed; });
  return { promise, resolve, reject };
}
const turns = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
const place = (recordingId: string, updatedAt: number) => ({ recordingId, trackId: "track", position: updatedAt, duration: 640, updatedAt });
/** The signed-in account's table of places, in memory. */
function table() {
  const rows = new Map<string, any>();
  const progress = localDB.progress;
  mock.method(progress, "put", async (row: any) => void rows.set(row.recordingId, row));
  mock.method(progress, "get", async (id: string) => rows.get(id));
  mock.method(progress, "filter", (keep: (row: any) => boolean) => ({ toArray: async () => [...rows.values()].filter(keep) }));
  mock.method(progress.db, "transaction", async (...args: any[]) => args.at(-1)());
  return rows;
}
let sent: string[] = [];
let rows: Map<string, any>;
beforeEach(() => {
  mock.restoreAll();
  sent = [];
  selectUserStorage(1);
  rows = table();
  mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    sent.push(`${body.recordingId}@${body.updatedAt}`);
    return Response.json({ progress: body });
  });
});

for (const end of ["is answered", "fails"] as const)
  test(`a held save goes by itself when the read ${end}, and not before, whatever asks for the saves to be sent`, async () => {
    const read = deferred();
    await saveProgress(place("book", 1), read.promise);
    await syncProgress();
    // A later save of the same recording waits with it.
    await saveProgress(place("book", 2));
    await syncProgress();
    await turns();
    assert.deepEqual(sent, []);
    assert.equal(rows.get("book").pending, true, "kept on this device at once");
    if (end === "fails") read.reject(new Error("no answer"));
    else read.resolve();
    await turns();
    assert.deepEqual(sent, ["book@2"]);
    assert.equal(rows.get("book").pending, false);
    await saveProgress(place("book", 3));
    await turns();
    assert.deepEqual(sent, ["book@2", "book@3"], "nothing is held any more");
  });

test("a second book's saves go while the first book's wait", async () => {
  const read = deferred();
  await saveProgress(place("book", 1), read.promise);
  await saveProgress(place("second", 2));
  await turns();
  assert.deepEqual(sent, ["second@2"]);
  read.resolve();
  await turns();
  assert.deepEqual(sent, ["second@2", "book@1"]);
});

test("another account's saves for the same recording are not held, and the first account's are not sent as that account's", async () => {
  const read = deferred();
  await saveProgress(place("book", 1), read.promise);
  selectUserStorage(2);
  table();
  await saveProgress(place("book", 5));
  await turns();
  assert.deepEqual(sent, ["book@5"]);
  read.resolve();
  await turns();
  assert.deepEqual(sent, ["book@5"]);
  selectUserStorage(1);
  mock.method(localDB.progress, "filter", (keep: (row: any) => boolean) => ({ toArray: async () => [...rows.values()].filter(keep) }));
  await syncProgress();
  await turns();
  assert.deepEqual(sent, ["book@5", "book@1"], "and it goes when that account is back");
});
