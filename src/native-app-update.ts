import { useSyncExternalStore } from "react";
import { getAuthToken, getOrCreateDeviceId, getServerOrigin, isNativeApp, onAuthContextChange } from "./api-config";
import { fetchWithoutSessionEffects } from "./lib";
import { readingUpdateCheckpoints } from "./update-checkpoint";
import { createNativeUpdateStore, type NativeUpdateDependencies } from "./native-app-update-state";

export function isAndroidUpdateApp(): boolean {
  if (!isNativeApp()) return false;
  const capacitor = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  return capacitor?.getPlatform?.() === "android";
}
const store = createNativeUpdateStore({
  isAndroid: isAndroidUpdateApp,
  context: () => ({ token: getAuthToken(), origin: getServerOrigin() }),
  appInfo: async () => (await import("@capacitor/app")).App.getInfo(),
  // Use the captured credential and the unwrapped fetch. In particular, neither the global 409 handler nor api()'s
  // 401 handler may affect a session that replaced this request while it was in flight.
  request: ({ origin, token }, channel) => fetchWithoutSessionEffects(`${origin}/api/app/android/updates/${channel}`, {
    headers: { Authorization: `Bearer ${token}`, "X-Sonder-Device-Id": getOrCreateDeviceId() },
    credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
  }),
  unauthorized: () => window.dispatchEvent(new Event("sonder:unauthorized")),
  checkpointReaders: () => readingUpdateCheckpoints.run(),
  install: async (options) => {
    const { registerPlugin } = await import("@capacitor/core");
    const plugin = registerPlugin<{ installUpdate(options: Parameters<NativeUpdateDependencies["install"]>[0]): Promise<{ status: "permission" | "installed" | "cancelled" }> }>("SonderAudio");
    return plugin.installUpdate(options);
  },
});
export const checkNativeUpdate = store.check;
export const installNativeUpdate = store.install;
export const dismissNativeUpdate = store.dismiss;
let started = false;
function start() {
  if (started || !isAndroidUpdateApp()) return;
  started = true;
  void checkNativeUpdate();
  setInterval(() => { if (document.visibilityState === "visible" && navigator.onLine) void checkNativeUpdate(); }, 5 * 60 * 1000);
  const again = () => { if (document.visibilityState === "visible" && navigator.onLine) void checkNativeUpdate(); };
  window.addEventListener("focus", again);
  window.addEventListener("online", again);
  window.addEventListener("sonder:authenticated", again);
  document.addEventListener("visibilitychange", again);
  onAuthContextChange(() => { store.authChanged(); void checkNativeUpdate(); });
}
function subscribe(listener: () => void) {
  const stop = store.subscribe(listener);
  start();
  return stop;
}
export function useNativeUpdate() { return useSyncExternalStore(subscribe, store.snapshot); }
export function useNativeUpdateNotice() { return useSyncExternalStore(subscribe, store.notice); }
