import { test } from "node:test";
import assert from "node:assert/strict";

const storage = new Map<string, string>();
globalThis.window = { fetch: globalThis.fetch, dispatchEvent: () => true } as any;
globalThis.location = { href: "http://localhost/", origin: "http://localhost" } as any;
globalThis.sessionStorage = { setItem() {} } as any;
globalThis.localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
} as any;
const { selectUserStorage, AccountChanged } = await import("../src/lib.ts");
const { saveReading } = await import("../src/reading.ts");

test("a reader save started for one account cannot write into the next account", async () => {
  selectUserStorage(1);
  storage.set("reader-position:book", JSON.stringify({ checkpoint: { revision: 1 }, baseRevision: 1, pending: false }));
  const saved = saveReading("book", { section: 1, paragraphId: "paragraph", progression: 0.5 });
  selectUserStorage(2, "user");
  await assert.rejects(saved, AccountChanged);
  assert.equal(storage.has("sonder-user-2:reader-position:book"), false);
});
