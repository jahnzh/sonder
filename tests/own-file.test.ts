// A part of the app that is a file of its own (src/own-file.ts, #908): what is asked for after a failed import, and
// what the server's answer means.
import test from "node:test";
import assert from "node:assert/strict";
import { askFor, FileNotLoaded, importedFile, ownFile, type FileFailure } from "../src/own-file";

const BASE = "https://sonder.test/assets/index-1.js";
const script = () => new Response("export{}", { headers: { "content-type": "text/javascript; charset=utf-8" } });
const appPage = () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });

/** A loader as the build writes it, whose own import always fails. */
function broken(calls: string[]) {
  const load = () => { calls.push("import"); return Promise.reject(new TypeError("Importing a module script failed.")); };
  load.toString = () => '()=>P(()=>import("./settings-page-Ab_1.js"),[])';
  return load as () => Promise<{ page: string }>;
}
const failure = (expected: FileFailure) => (error: unknown) => error instanceof FileNotLoaded && error.failure === expected;

test("the address is read from the import as the build writes it", () => {
  assert.equal(importedFile(() => 1, BASE), null);
  assert.equal(importedFile({ toString: () => "()=>P(()=>import(`./a-1.js`),[])" } as never, BASE), "https://sonder.test/assets/a-1.js");
  assert.equal(importedFile({ toString: () => 'async()=>{const{A:e}=await import("./b-2.js");return{A:e}}' } as never, BASE), "https://sonder.test/assets/b-2.js");
});

test("404, 410 and the app's own page in the file's place mean gone; no answer and a server error do not", async () => {
  const ask = (answer: () => Response) => askFor(BASE, async () => answer(), 1_000);
  assert.equal(await ask(script), "there");
  assert.equal(await ask(appPage), "gone");
  assert.equal(await ask(() => new Response("", { status: 404 })), "gone");
  assert.equal(await ask(() => new Response("", { status: 410 })), "gone");
  assert.equal(await ask(() => new Response("", { status: 502 })), "unreached");
  assert.equal(await askFor(BASE, () => Promise.reject(new TypeError("Failed to fetch")), 1_000), "unreached");
});

test("a file that failed is asked for again under an address of its own, and kept once it came", async () => {
  const calls: string[] = [];
  let online = false;
  const load = ownFile(broken(calls), {
    base: BASE, wait: 1_000,
    fetch: async (url) => { calls.push(`ask ${url}`); if (!online) throw new TypeError("Failed to fetch"); return script(); },
    importAt: async (url) => { calls.push(`import ${url}`); return { page: "settings" }; },
  });
  await assert.rejects(load(), failure("unreached"));
  await assert.rejects(load(), failure("unreached"));
  online = true;
  assert.deepEqual(await Promise.all([load(), load()]), [{ page: "settings" }, { page: "settings" }]);
  await load();
  const file = "https://sonder.test/assets/settings-page-Ab_1.js";
  assert.deepEqual(calls, ["import", `ask ${file}`, `ask ${file}`, `ask ${file}`, `import ${file}?again=1`]);
});

test("an import that fails again uses a new address each time", async () => {
  const addresses: string[] = [];
  const load = ownFile(broken([]), {
    base: BASE, wait: 1_000,
    fetch: async () => script(),
    importAt: async (url) => { addresses.push(new URL(url).search); if (addresses.length < 3) throw new TypeError(`Failed to fetch dynamically imported module: ${url}`); return { page: "settings" }; },
  });
  await assert.rejects(load(), failure("unreached"));
  await assert.rejects(load(), failure("unreached"));
  assert.deepEqual(await load(), { page: "settings" });
  assert.deepEqual(addresses, ["?again=1", "?again=2", "?again=3"]);
});

test("a file of an earlier build is gone", async () => {
  const load = ownFile(broken([]), { base: BASE, wait: 1_000, fetch: async () => appPage(), importAt: async () => assert.fail("imported a page") });
  await assert.rejects(load(), failure("gone"));
});

/** A loader whose own import is on its way until `arrive`. */
function slow() {
  let arrive!: (module: { page: string }) => void;
  const load = () => new Promise<{ page: string }>((resolve) => { arrive = resolve; });
  load.toString = () => '()=>P(()=>import("./settings-page-Ab_1.js"),[])';
  return { load, arrive: (module: { page: string }) => arrive(module) };
}

test("a file past its time is not reached, is not asked for beside its import, and tells when it comes", async () => {
  const { load: asked, arrive } = slow();
  const load = ownFile(asked, {
    base: BASE, wait: 20,
    fetch: async () => assert.fail("asked beside the import"),
    importAt: async () => assert.fail("imported again"),
  });
  let told: unknown = null;
  void load.arrival.then((module) => { told = module; });
  await assert.rejects(load(), failure("unreached"));
  assert.equal(told, null);
  arrive({ page: "settings" });
  await new Promise((done) => setTimeout(done, 0));
  assert.deepEqual(told, { page: "settings" });
  assert.deepEqual(await load(), { page: "settings" });
});

test("asked again before the first file came, it takes the one that comes first", async () => {
  for (const first of ["earlier", "again"]) {
    const { load: asked, arrive } = slow();
    let arriveAgain!: (module: { page: string }) => void;
    let importing = () => {};
    const load = ownFile(asked, {
      base: BASE, wait: 50,
      fetch: async () => script(),
      importAt: () => new Promise((resolve) => { arriveAgain = resolve; importing(); }),
    });
    await assert.rejects(load(), failure("unreached"));
    const imported = new Promise<void>((resolve) => { importing = resolve; });
    const second = load();
    await imported;
    if (first === "earlier") arrive({ page: first });
    else arriveAgain({ page: first });
    assert.deepEqual(await second, { page: first });
    // The other one changes nothing any more.
    arrive({ page: "earlier" });
    arriveAgain({ page: "again" });
    assert.deepEqual(await load(), { page: first });
  }
});

test("the check of the address stops after the head of the answer", async () => {
  let signal: AbortSignal | null | undefined;
  const answer = await askFor(BASE, async (_url, init) => { signal = init?.signal; assert.equal(signal?.aborted, false); return script(); }, 1_000);
  assert.equal(answer, "there");
  assert.equal(signal?.aborted, true);
  // One that never answers is stopped at its time.
  assert.equal(await askFor(BASE, (_url, init) => { signal = init?.signal; return new Promise<Response>(() => {}); }, 20), "unreached");
  assert.equal(signal?.aborted, true);
});

test("an error of the file's own code is passed on", async () => {
  const startsWith = (error: Error) =>
    ownFile(broken([]), { base: BASE, wait: 1_000, fetch: async () => script(), importAt: async () => { throw error; } })();
  for (const own of [new ReferenceError("x is not defined"), new TypeError("Cannot read properties of null (reading 'name')")])
    await assert.rejects(startsWith(own), (error) => error === own);
  // What Chromium, Firefox and WebKit say of a file that did not come.
  for (const message of [`Failed to fetch dynamically imported module: ${BASE}`, `error loading dynamically imported module: ${BASE}`, "Importing a module script failed.", "Importing a module script is canceled."])
    await assert.rejects(startsWith(new TypeError(message)), failure("unreached"));
});
