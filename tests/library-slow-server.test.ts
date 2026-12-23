// The library and the book list on a slow server or a slow line (#1080): a read that still arrives is never cut off,
// one that falls silent ends, and one slow or failing request does not make the app read the library over and over.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

const events = () => Object.assign(new EventTarget(), { fetch: globalThis.fetch });
globalThis.window = events() as any;
globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" }) as any;
Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
const { api, loadBooks, localDB, userId } = await import("../src/lib.ts");
const { connection } = await import("../src/connection.ts");
const { refreshLibraryWorks, setAccountStorageForTesting, startLibraryWorks } = await import("../src/library-works-store.ts");

/** The account's device tables in memory; what a read stored last. */
function device(t: TestContext) {
  const stored: { works: any[]; books: any[] } = { works: [], books: [] };
  const table = (name: "works" | "books") => ({
    toArray: async () => stored[name],
    clear: async () => void (stored[name] = []),
    bulkPut: async (rows: any[]) => void (stored[name] = rows),
  });
  const preferences = { get: async () => undefined, put: async () => {}, delete: async () => {} };
  const transaction = async (...args: any[]) => args.at(-1)();
  setAccountStorageForTesting(() => ({ owner: userId(), db: { works: table("works"), preferences, transaction } as any }));
  t.after(() => setAccountStorageForTesting());
  t.mock.method(localDB, "transaction", transaction as any);
  for (const [name, method] of Object.entries(table("books"))) t.mock.method(localDB.books, name as any, method as any);
  t.mock.method(localDB.progress, "toArray", async () => []);
  t.mock.method(localDB.progress, "filter", () => ({ toArray: async () => [] }) as any);
  return stored;
}
/** `answers` by path; a request without one stays open until its caller gives up. */
function server(t: TestContext, answers: Record<string, (signal: AbortSignal) => Response | Promise<Response>>) {
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", (async (url: any, init: any) => {
    const path = String(url);
    asked.push(path);
    const never = new Promise<never>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal.reason)));
    return answers[path] ? Promise.race([answers[path](init?.signal), never]) : never;
  }) as any);
  return { times: (path: string) => asked.filter((entry) => entry === path).length };
}
/** A body of `pieces` with `gap` ms before each; with `end` false it then says nothing more. */
function trickle(pieces: string[], gap: number, signal: AbortSignal, end = true) {
  return new Response(new ReadableStream({
    start(body) {
      let open = true;
      signal?.addEventListener("abort", () => { if (open) body.error(signal.reason); open = false; });
      pieces.forEach((piece, index) => setTimeout(() => {
        if (!open) return;
        body.enqueue(new TextEncoder().encode(piece));
        if (end && index === pieces.length - 1) { open = false; body.close(); }
      }, gap * (index + 1)));
    },
  }));
}
/** `seconds` pass, with everything that follows from them, or fewer when `work` settles. */
async function pass(t: TestContext, seconds: number, work?: Promise<unknown>) {
  let settled = false;
  void work?.then(() => { settled = true; }, () => { settled = true; });
  let second = 0;
  for (; second < seconds && !settled; second++) {
    t.mock.timers.tick(1_000);
    for (let turn = 0; turn < 8; turn++) await new Promise((next) => setImmediate(next));
  }
  return { settled, second };
}
const work = (workId: string) => ({ workId, title: "Bokmål på tregt nett", recordings: [], ebooks: [], readingSync: [], series: [] });
const clock = (t: TestContext) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
/** The text of `rows` in ten pieces. */
const pieces = (rows: unknown) => {
  const text = JSON.stringify(rows);
  const size = Math.ceil(text.length / 10);
  return Array.from({ length: 10 }, (_, index) => text.slice(index * size, (index + 1) * size));
};

test("the library and the book list arrive over a line so slow that they take 80 s and nothing else gets through", async (t) => {
  const stored = device(t);
  clock(t);
  const works = [work("w")];
  const books = [{ id: "b", recordingId: "r", tracks: [] }];
  server(t, {
    "/api/library": (signal) => trickle(pieces(works), 8_000, signal),
    "/api/books": (signal) => trickle(pieces(books), 8_000, signal),
  });
  const library = refreshLibraryWorks();
  const list = loadBooks();
  list.catch(() => {});
  await pass(t, 100, Promise.allSettled([library, list]));
  assert.deepEqual(stored.works, works);
  assert.deepEqual(await list, books);
});

test("a library that falls silent half-way is given up, and what the device holds stays", async (t) => {
  for (const [what, answers, most] of [
    ["the server answers nothing", {}, 20],
    ["only this answer is stuck", { "/api/health": () => Response.json({ ok: true }) }, 50],
  ] as const) await t.test(what, async (t) => {
    const stored = device(t);
    stored.works = [work("kept")];
    clock(t);
    server(t, { ...answers, "/api/library": (signal) => trickle(['[{"workId":"new"'], 1_000, signal, false) });
    const { settled } = await pass(t, most, refreshLibraryWorks());
    assert.equal(settled, true);
    assert.deepEqual(stored.works, [work("kept")]);
  });
});

test("a library that is slow or fails while the server answers everything else is not read over and over", async (t) => {
  for (const what of ["slow", "failing"] as const) await t.test(what, async (t) => {
    const stored = device(t);
    clock(t);
    connection.answered();
    let answer!: (response: Response) => void;
    const requests = server(t, {
      "/api/health": () => Response.json({ ok: true }),
      "/api/settings": () => Response.json({}),
      "/api/library": () => {
        if (what === "failing") throw new TypeError("Failed to fetch");
        return new Promise((resolve) => { answer = resolve; });
      },
    });
    const states: boolean[] = [];
    t.after(connection.subscribe((state) => states.push(state.reached)));
    // The loader's own listeners, which read again when the connection is back; they start once for the module.
    startLibraryWorks();
    const read = refreshLibraryWorks(false);
    for (let round = 0; round < 20; round++) {
      await api("/settings");
      await pass(t, 3);
    }
    assert.ok(requests.times("/api/library") <= 2, `asked ${requests.times("/api/library")} times in a minute`);
    assert.deepEqual(states, [], "the connection never went away");
    if (what === "failing") return;
    const late = [work("late")];
    answer(Response.json(late));
    await pass(t, 5, read);
    assert.deepEqual(stored.works, late);
  });
});
