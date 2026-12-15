import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { chunkValidator, completeChunks } from "../src/device-chunks.ts";
import type { Download } from "../src/types.ts";

function fixture() {
  const item: Download = { trackId: "a", recordingId: "r", name: "Book", size: 9, completedAt: 1, storage: "chunks", mime: "audio/mp4", generation: "one" };
  const chunks = ["ab", "cdef", "ghi"].map((text, index) => ({ offset: [0, 2, 6][index], blob: new Blob([text]) }));
  return { item, chunks };
}

test("foreground validation shares a pending read, rechecks counts, drops missing chunks and checks replacements", async () => {
  const { item, chunks } = fixture();
  let lists = 0;
  const index = { count: async () => chunks.length, toArray: async () => (++lists, chunks) };
  const valid = chunkValidator();
  const check = valid(item, index);
  assert.equal(check, valid(item, index));
  assert.equal(await check, true);
  assert.equal(await valid(item, index), true);
  assert.equal(lists, 1);
  assert.equal(await valid({ ...item, generation: "two" }, index), true);
  assert.equal(lists, 2);
  chunks.pop();
  assert.equal(await valid(item, index), false);
  assert.equal(completeChunks(chunks, 6), true);
  chunks[1].offset = 3;
  assert.equal(completeChunks(chunks, 6), false);
});

// Exercise the installed worker's request handling against a tiny IndexedDB test double.
function worker() {
  const { item, chunks } = fixture();
  const preferences = new Map<string, { value: unknown }>();
  const reads: number[] = [];
  const events: Record<string, (event: { data: string; waitUntil: (promise: Promise<unknown>) => void }) => void> = {};
  let lists = 0;
  let exists = true;
  const request = (result: unknown) => {
    const event = { result, onsuccess: () => {} };
    queueMicrotask(() => event.onsuccess());
    return event;
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: (names: string | string[]) => {
      const tx = {
        oncomplete: () => {},
        objectStore: (name: string) => ({
          get: (key: string | [string, number]) => {
            if (name === "preferences") return request(preferences.get(String(key)));
            if (name === "downloads") return request(exists ? { ...item } : undefined);
            const offset = Number(key[1]);
            reads.push(offset);
            return request(chunks.find((chunk) => chunk.offset === offset));
          },
          index: () => ({
            count: () => request(chunks.length),
            getAll: () => (++lists, request(chunks)),
          }),
        }),
      };
      if (Array.isArray(names)) queueMicrotask(() => tx.oncomplete());
      return tx;
    },
  };
  const worker = runInNewContext(readFileSync("public/sw.js", "utf8") + "\nmedia", {
    indexedDB: { open: () => request(db) },
    self: { addEventListener: (name: string, handler: typeof events[string]) => { events[name] = handler; } },
    caches: { delete: async () => true },
    navigator: { storage: { getDirectory: async () => ({
      getDirectoryHandle: async () => ({ getFileHandle: async () => ({ getFile: async () => new Blob(["abcdefghi"]) }) }),
    }) } },
    Blob, URL, Response, ReadableStream,
  });
  const get = (range?: string, method = "GET"): Promise<Response> =>
    worker(new Request("https://test.invalid/api/media/a?source=device", { method, headers: range ? { range } : {} }), {});
  return {
    item, chunks, preferences, reads, get, lists: () => lists,
    remove: () => { exists = false; },
    reset: () => events.message({ data: "clear-stream-cache", waitUntil() {} }),
  };
}

test("device HEAD validates once, small and suffix ranges read only overlapping pieces, invalid ranges are 416", async () => {
  const w = worker();
  const head = await w.get(undefined, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), "9");
  assert.equal(head.headers.get("X-Sonder-Media-Source"), "device");
  assert.deepEqual(w.reads, []);
  const answer = await w.get("bytes=5-7");
  assert.equal(answer.status, 206);
  assert.equal(answer.headers.get("Content-Range"), "bytes 5-7/9");
  assert.equal(await answer.text(), "fgh");
  assert.deepEqual(w.reads, [2, 6]);
  assert.equal(await (await w.get("bytes=-2")).text(), "hi");
  assert.deepEqual(w.reads, [2, 6, 6]);
  assert.equal(await (await w.get("bytes=2-")).text(), "cdefghi");
  assert.equal(await (await w.get()).text(), "abcdefghi");
  for (const range of ["bytes=9-", "bytes=3-2", "bytes=-", "bytes=0-1,3-5"]) {
    const invalid = await w.get(range);
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get("Content-Range"), "bytes */9");
  }
  assert.equal(w.lists(), 1);
  w.reset();
  await w.get(undefined, "HEAD");
  assert.equal(w.lists(), 2);
});

test("missing, replaced, incomplete, faulty and signed-out device copies never use an old offset table", async () => {
  const w = worker();
  await w.get(undefined, "HEAD");
  w.preferences.set("auth", { value: { required: true, authenticated: false } });
  assert.equal((await w.get()).status, 404);
  w.preferences.clear();
  w.preferences.set("device-fault:r", { value: true });
  assert.equal((await w.get()).status, 404);
  w.preferences.clear();
  w.item.generation = "two";
  w.chunks[0].blob = new Blob(["12"]);
  assert.equal(await (await w.get("bytes=0-1")).text(), "12");
  assert.equal(w.lists(), 2);
  w.chunks.pop();
  assert.equal((await w.get("bytes=0-1")).status, 404);
  w.remove();
  assert.equal((await w.get(undefined, "HEAD")).status, 404);
});

test("an open-ended stream pulls on demand and refuses to splice together two generations", async () => {
  const w = worker();
  const response = await w.get("bytes=0-");
  assert.deepEqual(w.reads, [0]);
  w.item.generation = "replacement";
  await assert.rejects(response.text(), /no longer available/);
  const next = await w.get("bytes=0-");
  await next.body!.cancel();
  assert.deepEqual(w.reads, [0, 2, 0]);
});

test("the legacy Blob and OPFS paths still check the complete file and serve byte ranges", async () => {
  for (const storage of ["idb", "opfs"] as const) {
    const w = worker();
    w.item.storage = storage;
    if (storage === "idb") w.item.blob = new Blob(["abcdefghi"]);
    assert.equal(await (await w.get("bytes=1-3")).text(), "bcd");
    w.item.size++;
    assert.equal((await w.get()).status, 404);
    assert.equal(w.lists(), 0);
  }
});

test("both validators reject a gap, overlap or empty chunk before serving any bytes", async () => {
  for (const offset of [1, 3, null]) {
    const w = worker();
    if (offset === null) w.chunks[1].blob = new Blob([]);
    else w.chunks[1].offset = offset;
    assert.equal(completeChunks(w.chunks, w.item.size), false);
    assert.equal((await w.get(undefined, "HEAD")).status, 404);
  }
});
