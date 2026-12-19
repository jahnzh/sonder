import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { transformWithEsbuild } from "vite";

type CapturedCall = { input: RequestInfo | URL; init?: RequestInit };
let captured: CapturedCall[] = [];
let mockNativeFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = async (input, init) => {
  captured.push({ input, init });
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
};

const localStore = new Map<string, string>();
const sessionStore = new Map<string, string>();

const makeStorage = (map: Map<string, string>): Storage => ({
  get length() {
    return map.size;
  },
  clear: () => map.clear(),
  getItem: (key: string) => map.get(key) ?? null,
  key: (index: number) => [...map.keys()][index] ?? null,
  removeItem: (key: string) => {
    map.delete(key);
  },
  setItem: (key: string, value: string) => {
    map.set(key, String(value));
  },
});

const windowStub = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => mockNativeFetch(input, init),
  dispatchEvent: () => {},
};
const locationStub = {
  href: "https://localhost/",
  origin: "https://localhost",
  reload: () => {},
};

(globalThis as unknown as { window: unknown }).window = windowStub;
(globalThis as unknown as { location: unknown }).location = locationStub;
(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage(localStore);
(globalThis as unknown as { sessionStorage: Storage }).sessionStorage = makeStorage(sessionStore);

const apiConfig = await import("../src/api-config.ts");
const lib = await import("../src/lib.ts");

beforeEach(() => {
  captured = [];
  localStore.clear();
  sessionStore.clear();
  apiConfig.setNativeAppForTesting(null);
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  locationStub.href = "https://localhost/";
  locationStub.origin = "https://localhost";
});

afterEach(() => {
  apiConfig.setNativeAppForTesting(null);
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

test("web mode leaves origin empty and /api URLs relative", () => {
  assert.equal(apiConfig.isNativeApp(), false);
  assert.equal(apiConfig.getServerOrigin(), "");
  assert.equal(apiConfig.apiUrl("/api/books"), "/api/books");
  assert.equal(apiConfig.apiUrl("/api/media/track-1?source=auto"), "/api/media/track-1?source=auto");
  assert.equal(apiConfig.apiUrl("https://cdn.example/cover.jpg"), "https://cdn.example/cover.jpg");
  assert.equal(apiConfig.apiUrl("blob:https://localhost/123"), "blob:https://localhost/123");
  assert.equal(apiConfig.apiUrl("data:image/png;base64,abc"), "data:image/png;base64,abc");
  assert.equal(apiConfig.apiUrl("/covers/demo.svg"), "/covers/demo.svg");
});

test("native mode defaults to https://sonder.pecori.no and normalizes/validates server origin", () => {
  (globalThis as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
    isNativePlatform: () => true,
  };
  assert.equal(apiConfig.isNativeApp(), true);
  assert.equal(apiConfig.getServerOrigin(), apiConfig.DEFAULT_NATIVE_SERVER_ORIGIN);
  assert.equal(apiConfig.apiUrl("/api/books"), "https://sonder.pecori.no/api/books");
  assert.equal(apiConfig.apiUrl("https://other.example/img.png"), "https://other.example/img.png");

  // Strips trailing slash and path.
  assert.equal(apiConfig.setServerOrigin("  https://my.sonder.test:8443/extra/path/ "), "https://my.sonder.test:8443");
  assert.equal(apiConfig.getServerOrigin(), "https://my.sonder.test:8443");
  assert.equal(apiConfig.apiUrl("/api/library"), "https://my.sonder.test:8443/api/library");

  // Rejects invalid schemes and malformed URLs.
  for (const bad of ["", "   ", "javascript:alert(1)", "ftp://sonder.pecori.no", "not-a-url", "sonder.pecori.no"]) {
    assert.throws(() => apiConfig.setServerOrigin(bad), /server address|http/i, `expected throw for ${JSON.stringify(bad)}`);
  }
});

test("a beta web bundle starts without a production server and accepts an explicit test server", async () => {
  const source = await readFile(new URL("../src/api-config.ts", import.meta.url), "utf8");
  const transformed = await transformWithEsbuild(source, "api-config.ts", {
    format: "esm",
    define: { "import.meta.env": JSON.stringify({ VITE_SONDER_ANDROID_BETA: "1" }) },
  });
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(transformed.code).toString("base64")}`;
  const beta: typeof apiConfig = await import(moduleUrl);
  beta.setNativeAppForTesting(true);
  assert.equal(beta.getServerOrigin(), "");
  assert.equal(beta.apiUrl("/api/books"), "/api/books");
  beta.setServerOrigin("http://127.0.0.1:4173");
  assert.equal(beta.apiUrl("/api/books"), "http://127.0.0.1:4173/api/books");
  beta.setNativeAppForTesting(null);
});

test("isApiRequestUrl matches configured origin and relative /api/*, rejects third-party origins", () => {
  apiConfig.setNativeAppForTesting(true);
  apiConfig.setServerOrigin("https://sonder.pecori.no");

  assert.equal(apiConfig.isApiRequestUrl("/api/books"), true);
  assert.equal(apiConfig.isApiRequestUrl("https://sonder.pecori.no/api/books"), true);
  assert.equal(apiConfig.isApiRequestUrl("https://sonder.pecori.no/api/media/t1?source=auto"), true);
  assert.equal(apiConfig.isApiRequestUrl("https://sonder.pecori.no/covers/a.svg"), false);
  assert.equal(apiConfig.isApiRequestUrl("https://evil.example/api/books"), false);
  assert.equal(apiConfig.isApiRequestUrl("https://localhost/api/books"), false);
});

test("auth token storage and device ID format validation", () => {
  assert.equal(apiConfig.getAuthToken(), null);
  apiConfig.setAuthToken("  abc123token  ");
  assert.equal(apiConfig.getAuthToken(), "abc123token");
  apiConfig.setAuthToken(null);
  assert.equal(apiConfig.getAuthToken(), null);

  // Generates a valid device ID matching server/device-keep.ts rule.
  const id1 = apiConfig.getOrCreateDeviceId();
  assert.match(id1, /^[A-Za-z0-9_-]{22,64}$/);
  assert.equal(apiConfig.getOrCreateDeviceId(), id1);

  // Replaces legacy/corrupted short or invalid device IDs.
  localStore.set("sonder-device-id", "too:short");
  const id2 = apiConfig.getOrCreateDeviceId();
  assert.match(id2, /^[A-Za-z0-9_-]{22,64}$/);
  assert.notEqual(id2, "too:short");
});

test("window.fetch rewrites native /api requests, injects Bearer & device headers, and never leaks to third-party origins", async () => {
  apiConfig.setNativeAppForTesting(true);
  apiConfig.setServerOrigin("https://sonder.pecori.no");
  apiConfig.setAuthToken("secret-mobile-token");
  lib.selectUserStorage(2, "user");

  // 1. Relative /api/books gets rewritten and receives Bearer, Device-ID, and User-ID headers.
  await window.fetch("/api/books");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].input, "https://sonder.pecori.no/api/books");
  const h1 = new Headers(captured[0].init?.headers);
  assert.equal(h1.get("Authorization"), "Bearer secret-mobile-token");
  assert.match(h1.get("X-Sonder-Device-Id") ?? "", /^[A-Za-z0-9_-]{22,64}$/);
  assert.equal(h1.get("X-Sonder-User-Id"), "2");

  // 2. Request object targeting local origin /api/* gets rewritten to server origin.
  await window.fetch(new Request("https://localhost/api/library?foo=1", { method: "GET" }));
  assert.equal(captured.length, 2);
  assert.ok(captured[1].input instanceof Request);
  assert.equal((captured[1].input as Request).url, "https://sonder.pecori.no/api/library?foo=1");
  const h2 = new Headers(captured[1].init?.headers);
  assert.equal(h2.get("Authorization"), "Bearer secret-mobile-token");

  // 3. Explicit Authorization header is not overwritten.
  await window.fetch("/api/books", { headers: { Authorization: "Bearer custom-override" } });
  const h3 = new Headers(captured[2].init?.headers);
  assert.equal(h3.get("Authorization"), "Bearer custom-override");

  // 4. Third-party origin NEVER receives Authorization, X-Sonder-Device-Id, or X-Sonder-User-Id.
  await window.fetch("https://thirdparty.example/api/steal");
  assert.equal(captured.length, 4);
  assert.equal(captured[3].input, "https://thirdparty.example/api/steal");
  const h4 = new Headers(captured[3].init?.headers);
  assert.equal(h4.get("Authorization"), null);
  assert.equal(h4.get("X-Sonder-Device-Id"), null);
  assert.equal(h4.get("X-Sonder-User-Id"), null);
});
