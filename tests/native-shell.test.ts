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

const apiConfig = await import("../src/api-config.ts");
const nativeShell = await import("../src/native-shell.ts");

beforeEach(() => {
  localStore.clear();
  apiConfig.setNativeAppForTesting(null);
  nativeShell.resetNativeShellForTesting();
});

afterEach(() => {
  apiConfig.setNativeAppForTesting(null);
  nativeShell.resetNativeShellForTesting();
});

test("initNativeShell is a no-op on web and never touches plugins", async () => {
  let called = false;
  await nativeShell.initNativeShell({
    preferences: {
      async get() { called = true; return { value: null }; },
      async set() { called = true; },
      async remove() { called = true; },
    },
    app: {
      async addListener() { called = true; return { remove: async () => {} }; },
      async minimizeApp() { called = true; },
    },
    statusBar: {
      async setStyle() { called = true; },
      async setBackgroundColor() { called = true; },
      darkStyle: "DARK",
    },
  });
  assert.equal(called, false);
});

test("initNativeShell hydrates Preferences into api-config, mirrors writes, configures StatusBar, and registers backButton", async () => {
  apiConfig.setNativeAppForTesting(true);
  const prefs = new Map<string, string>([
    ["sonder-server-origin", "https://custom.sonder.test/"],
    ["sonder-auth-token", "persisted-token-123"],
    ["sonder-device-id", "550e8400-e29b-41d4-a716-446655440000"],
  ]);
  const statusCalls: unknown[] = [];
  let backHandler: ((e: { canGoBack: boolean }) => void) | null = null;
  let minimized = 0;

  await nativeShell.initNativeShell({
    preferences: {
      async get({ key }) { return { value: prefs.get(key) ?? null }; },
      async set({ key, value }) { prefs.set(key, value); },
      async remove({ key }) { prefs.delete(key); },
    },
    app: {
      async addListener(_event, fn) {
        backHandler = fn;
        return { remove: async () => {} };
      },
      async minimizeApp() { minimized++; },
    },
    statusBar: {
      async setStyle(o) { statusCalls.push(["style", o.style]); },
      async setBackgroundColor(o) { statusCalls.push(["bg", o.color]); },
      darkStyle: "DARK",
    },
  });

  // Hydrated values are immediately available synchronously.
  assert.equal(apiConfig.getServerOrigin(), "https://custom.sonder.test");
  assert.equal(apiConfig.getAuthToken(), "persisted-token-123");
  assert.equal(apiConfig.getOrCreateDeviceId(), "550e8400-e29b-41d4-a716-446655440000");

  // StatusBar was configured for dark theme (#101510).
  assert.deepEqual(statusCalls, [
    ["style", "DARK"],
    ["bg", "#101510"],
  ]);
  assert.ok(backHandler, "backButton listener was registered");

  // Writes mirror back into Preferences.
  apiConfig.setServerOrigin("https://next.sonder.test");
  apiConfig.setAuthToken("new-tok");
  assert.equal(prefs.get("sonder-server-origin"), "https://next.sonder.test");
  assert.equal(prefs.get("sonder-auth-token"), "new-tok");

  apiConfig.setAuthToken(null);
  assert.equal(prefs.has("sonder-auth-token"), false);
  assert.equal(minimized, 0);
});

test("plugins that never answer do not hold the start (#1080)", async () => {
  apiConfig.setNativeAppForTesting(true);
  localStore.set("sonder-auth-token", "mirrored-token");
  const never = () => new Promise<never>(() => {});
  const started = Date.now();
  await nativeShell.initNativeShell({
    preferences: { get: never, set: never, remove: never },
    app: { addListener: never, minimizeApp: never },
    statusBar: { setStyle: never, setBackgroundColor: never, darkStyle: "DARK" },
  });
  assert.ok(Date.now() - started < 2 * nativeShell.PLUGIN_ANSWER_MS + 1000);
  // The token the last run mirrored into localStorage still signs the app in.
  assert.equal(apiConfig.getAuthToken(), "mirrored-token");
});
