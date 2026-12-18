import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

const localStore = new Map<string, string>();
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

(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage(localStore);

const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

let blobCounter = 0;
let revoked: string[] = [];
let fetchCalls: string[] = [];
let fetchImpl: (url: string) => Promise<Response> = async () =>
  new Response(new Blob(["img"]), { status: 200 });

const apiConfig = await import("../src/api-config.ts");
const authBlob = await import("../src/auth-blob-url.ts");
const preparedHtml = await import("../src/prepared-html.ts");
const { allowedPictureAddress, refusedElement } = await import("../src/prepared-text-rules.ts");

beforeEach(() => {
  blobCounter = 0;
  revoked = [];
  fetchCalls = [];
  localStore.clear();
  apiConfig.setNativeAppForTesting(null);
  authBlob.setAuthBlobCacheLimitForTesting(authBlob.DEFAULT_MAX_AUTH_BLOB_ENTRIES);
  authBlob.clearAuthBlobUrls();
  preparedHtml.registerPictureUrlResolver(null);
  fetchImpl = async () => new Response(new Blob(["img"]), { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push(url);
    return fetchImpl(url);
  }) as typeof fetch;
  URL.createObjectURL = () => `blob:test/${++blobCounter}`;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
});

afterEach(() => {
  authBlob.clearAuthBlobUrls();
  authBlob.setAuthBlobCacheLimitForTesting(authBlob.DEFAULT_MAX_AUTH_BLOB_ENTRIES);
  preparedHtml.registerPictureUrlResolver(null);
  apiConfig.setNativeAppForTesting(null);
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

test("resolveAuthBlobUrl caches results and deduplicates concurrent in-flight fetches", async () => {
  let resolveFetch!: (res: Response) => void;
  fetchImpl = () =>
    new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });

  const p1 = authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/a.jpg");
  const p2 = authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/a.jpg");
  assert.equal(fetchCalls.length, 1);

  resolveFetch(new Response(new Blob(["a"]), { status: 200 }));
  const [u1, u2] = await Promise.all([p1, p2]);
  assert.equal(u1, "blob:test/1");
  assert.equal(u2, "blob:test/1");

  // Subsequent lookup hits cache without another fetch.
  const u3 = await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/a.jpg");
  assert.equal(u3, "blob:test/1");
  assert.equal(fetchCalls.length, 1);
});

test("resolveAuthBlobUrl evicts LRU entries and revokes their blob URLs", async () => {
  authBlob.setAuthBlobCacheLimitForTesting(2);

  const u1 = await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/1.jpg");
  const u2 = await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/2.jpg");
  assert.equal(u1, "blob:test/1");
  assert.equal(u2, "blob:test/2");
  assert.deepEqual(revoked, []);

  // Touch entry 1 so entry 2 becomes least recently used.
  await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/1.jpg");

  const u3 = await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/3.jpg");
  assert.equal(u3, "blob:test/3");
  assert.deepEqual(revoked, ["blob:test/2"]);
});

test("failed fetch returns null and is not cached", async () => {
  let attempt = 0;
  fetchImpl = async () => (++attempt === 1 ? new Response(null, { status: 401 }) : new Response(new Blob(["ok"]), { status: 200 }));

  const first = await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/fail.jpg");
  assert.equal(first, null);
  assert.equal(fetchCalls.length, 1);

  const second = await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/fail.jpg");
  assert.equal(second, "blob:test/1");
  assert.equal(fetchCalls.length, 2);
});

test("clearAuthBlobUrls revokes all cached URLs and is triggered on setAuthToken(null) and origin change", async () => {
  apiConfig.setNativeAppForTesting(true);
  apiConfig.setServerOrigin("https://sonder.pecori.no");
  apiConfig.setAuthToken("tok-1");

  await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/a.jpg");
  await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/b.jpg");
  assert.deepEqual(revoked, []);

  // Clearing auth token revokes all cached blob URLs.
  apiConfig.setAuthToken(null);
  assert.deepEqual(revoked, ["blob:test/1", "blob:test/2"]);

  // Changing server origin also revokes cached blob URLs.
  await authBlob.resolveAuthBlobUrl("https://sonder.pecori.no/api/covers/c.jpg");
  apiConfig.setServerOrigin("https://other.sonder.test");
  assert.deepEqual(revoked, ["blob:test/1", "blob:test/2", "blob:test/3"]);
});

test("prepared-text allowlist still rejects blob:/javascript:/external URLs and picture resolver rewrites valid paths", async () => {
  const base = "/api/reader/eb-1/prepared/0123456789abcdef";
  const validPath = `${base}/pictures/1.png`;

  assert.equal(allowedPictureAddress(validPath, base), true);
  assert.equal(allowedPictureAddress("blob:https://localhost/123", base), false);
  assert.equal(allowedPictureAddress("javascript:alert(1)", base), false);
  assert.equal(allowedPictureAddress("https://evil.example/pic.png", base), false);
  assert.equal(allowedPictureAddress("capacitor://localhost/_capacitor_file_/a.png", base), false);

  const makeImg = (src: string) => ({
    localName: "img",
    attributes: [{ name: "src", value: src }],
    getAttribute: (name: string) => (name === "src" ? src : null),
  });
  assert.equal(refusedElement(makeImg(validPath), base), null);
  assert.notEqual(refusedElement(makeImg("blob:https://localhost/123"), base), null);
  assert.notEqual(refusedElement(makeImg("https://evil.example/pic.png"), base), null);

  // On web with no custom resolver, resolvePictureUrl returns null (unchanged).
  assert.equal(preparedHtml.resolvePictureUrl(validPath), null);

  // Custom resolver rewrites valid path (e.g., native offline file).
  preparedHtml.registerPictureUrlResolver((path) => (path === validPath ? "capacitor://localhost/_capacitor_file_/fig1.png" : null));
  assert.equal(preparedHtml.resolvePictureUrl(validPath), "capacitor://localhost/_capacitor_file_/fig1.png");

  // In native mode with no custom hit, falls back to resolveAuthBlobUrl(apiUrl(validPath)).
  apiConfig.setNativeAppForTesting(true);
  apiConfig.setServerOrigin("https://sonder.pecori.no");
  preparedHtml.registerPictureUrlResolver(() => null);
  const resolved = await preparedHtml.resolvePictureUrl(validPath);
  assert.equal(resolved, "blob:test/1");
  assert.deepEqual(fetchCalls, [`https://sonder.pecori.no${validPath}`]);
});
