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
  const ask = (answer: () => Response) => askFor(BASE, async () => answer());
  assert.equal(await ask(script), "there");
  assert.equal(await ask(appPage), "gone");
  assert.equal(await ask(() => new Response("", { status: 404 })), "gone");
  assert.equal(await ask(() => new Response("", { status: 410 })), "gone");
  assert.equal(await ask(() => new Response("", { status: 502 })), "unreached");
  assert.equal(await askFor(BASE, () => Promise.reject(new TypeError("Failed to fetch"))), "unreached");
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
    importAt: async (url) => { addresses.push(new URL(url).search); if (addresses.length < 3) throw new Error("cut off"); return { page: "settings" }; },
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

test("a file that never answers is not reached after a while, and is kept when it comes later", async () => {
  let arrive!: (module: { page: string }) => void;
  const asked = () => new Promise<{ page: string }>((resolve) => { arrive = resolve; });
  asked.toString = () => '()=>P(()=>import("./settings-page-Ab_1.js"),[])';
  const load = ownFile(asked, {
    base: BASE, wait: 20,
    fetch: () => new Promise<Response>(() => {}),
    importAt: async () => assert.fail("imported again"),
  });
  await assert.rejects(load(), failure("unreached"));
  arrive({ page: "settings" });
  await new Promise((done) => setTimeout(done, 0));
  assert.deepEqual(await load(), { page: "settings" });
});
