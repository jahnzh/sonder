import { test } from "node:test";
import assert from "node:assert/strict";
import { createNativeUpdateStore, type NativeUpdateDependencies } from "../src/native-app-update-state";

const release = (versionCode: number, sha = String(versionCode % 10).repeat(64)) => ({
  available: true, channel: "stable", packageName: "no.pecori.sonder", versionCode,
  versionName: `1.0.${versionCode}`, size: 100, sha256: sha,
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function fixture() {
  let token: string | null = "old";
  let origin = "https://example.invalid";
  let response: () => Promise<Response> = async () => reply({ available: false });
  let install: NativeUpdateDependencies["install"] = async () => ({ status: "cancelled" });
  let unauthorized = 0, pagehides = 0, pauses = 0;
  const events = new EventTarget();
  events.addEventListener("pagehide", () => pagehides++);
  const deps: NativeUpdateDependencies = {
    isAndroid: () => true,
    context: () => ({ token, origin }),
    appInfo: async () => ({ id: "no.pecori.sonder", build: "40" }),
    request: async () => response(),
    unauthorized: () => { unauthorized++; },
    flushProgress: async () => {},
    install: async (options) => install(options),
  };
  const store = createNativeUpdateStore(deps);
  return { store, events, setToken: (value: string | null) => { token = value; },
    setOrigin: (value: string) => { origin = value; }, setResponse: (value: typeof response) => { response = value; },
    setInstall: (value: typeof install) => { install = value; },
    pause: () => { pauses++; }, counts: () => ({ unauthorized, pagehides, pauses }) };
}

test("a delayed old session 401 cannot log out the new session", async () => {
  const f = fixture();
  let resolve!: (value: Response) => void;
  f.setResponse(() => new Promise((done) => { resolve = done; }));
  const old = f.store.check(true);
  await new Promise((done) => setImmediate(done));
  f.setToken("new");
  f.store.authChanged();
  f.setResponse(async () => reply(release(41)));
  await f.store.check();
  resolve(reply({ error: "expired" }, 401));
  await old;
  assert.equal(f.counts().unauthorized, 0);
  assert.equal(f.store.snapshot().available?.versionCode, 41);
  f.setResponse(async () => reply({ error: "expired" }, 401));
  await f.store.check(true);
  assert.equal(f.counts().unauthorized, 1);
});

test("a failed update preparation never emits pagehide or interrupts a Keep save", async () => {
  const f = fixture();
  f.setResponse(async () => reply(release(41)));
  await f.store.check();
  let keepRunning = true;
  f.events.addEventListener("pagehide", () => { keepRunning = false; });
  const previousWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", { value: f.events, configurable: true, writable: true });
  f.setInstall(async () => { throw new Error("Download failed"); });
  try { await f.store.install(f.pause); } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", { value: previousWindow, configurable: true, writable: true });
  }
  assert.equal(keepRunning, true);
  assert.deepEqual(f.counts(), { unauthorized: 0, pagehides: 0, pauses: 1 });
  assert.equal(f.store.snapshot().message, "Download failed");
  assert.equal(f.store.snapshot().installing, false);
});

test("background discovery clears an obsolete manual no-update message", async () => {
  const f = fixture();
  await f.store.check(true);
  assert.equal(f.store.snapshot().message, "No newer update is available.");
  f.setResponse(async () => reply(release(41)));
  await f.store.check();
  assert.equal(f.store.snapshot().available?.versionCode, 41);
  assert.equal(f.store.snapshot().message, null);
});

test("a superseded download refreshes metadata and waits for an explicit second install", async () => {
  const f = fixture();
  f.setResponse(async () => reply(release(41)));
  await f.store.check();
  let attempted = 0;
  f.setInstall(async (options) => {
    attempted++;
    assert.equal(options.versionCode, 41);
    throw Object.assign(new Error("Update replaced"), { code: "UPDATE_SUPERSEDED" });
  });
  f.setResponse(async () => reply(release(42)));
  await f.store.install(f.pause);
  assert.equal(attempted, 1);
  assert.equal(f.store.snapshot().available?.versionCode, 42);
  assert.match(f.store.snapshot().message ?? "", /newer update/i);
  assert.equal(f.store.snapshot().installing, false);
});

test("refresh after a superseded download leaves a retry if discovery fails", async () => {
  const f = fixture();
  f.setResponse(async () => reply(release(41)));
  await f.store.check();
  f.setInstall(async () => { throw Object.assign(new Error("Update replaced"), { code: "UPDATE_SUPERSEDED" }); });
  f.setResponse(async () => { throw new Error("offline"); });
  await f.store.install(f.pause);
  assert.equal(f.store.snapshot().available, null);
  assert.match(f.store.snapshot().message ?? "", /check.*try again/i);
});

test("a token change alone invalidates an unanswered old-session response", async () => {
  const f = fixture();
  let resolve!: (value: Response) => void;
  f.setResponse(() => new Promise((done) => { resolve = done; }));
  const old = f.store.check();
  await new Promise((done) => setImmediate(done));
  f.setToken("new");
  resolve(reply({ error: "expired" }, 401));
  await old;
  assert.equal(f.counts().unauthorized, 0);
});

test("repeated taps cannot start two installer downloads", async () => {
  const f = fixture();
  f.setResponse(async () => reply(release(41)));
  await f.store.check();
  let resolve!: (value: { status: "cancelled" }) => void;
  let attempts = 0;
  f.setInstall(async () => { attempts++; return new Promise((done) => { resolve = done; }); });
  const first = f.store.install(f.pause);
  await new Promise((done) => setImmediate(done));
  await f.store.install(f.pause);
  assert.equal(attempts, 1);
  resolve({ status: "cancelled" });
  await first;
  assert.match(f.store.snapshot().message ?? "", /cancelled/i);
});
