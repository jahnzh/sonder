import { useSyncExternalStore } from "react";
import { getAuthToken, getServerOrigin, isNativeApp, onAuthContextChange } from "./api-config";
import { androidUpdateChannel, newerAndroidUpdate, parseAndroidUpdate, type AndroidUpdate } from "./android-update-contract";
import { api, localDB } from "./lib";

type UpdateState = { available: AndroidUpdate | null; checking: boolean; installing: boolean; message: string | null };
const initial: UpdateState = { available: null, checking: false, installing: false, message: null };
let state = initial;
let started = false;
let generation = 0;
let dismissed: string | null = null;
const listeners = new Set<() => void>();

export function isAndroidUpdateApp(): boolean {
  if (!isNativeApp()) return false;
  const capacitor = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  return capacitor?.getPlatform?.() === "android";
}
function set(patch: Partial<UpdateState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

/** Only the installed package determines which channel can be offered. */
export async function checkNativeUpdate(showErrors = false): Promise<void> {
  if (!isAndroidUpdateApp()) return;
  const token = getAuthToken();
  const origin = getServerOrigin();
  if (!token || !origin) { set({ available: null, checking: false }); return; }
  if (!origin.startsWith("https://")) {
    set({ available: null, checking: false, ...(showErrors ? { message: "Updates require an HTTPS server." } : {}) });
    return;
  }
  const run = ++generation;
  set({ checking: true, ...(showErrors ? { message: null } : {}) });
  try {
    const { App } = await import("@capacitor/app");
    const info = await App.getInfo();
    const channel = androidUpdateChannel(info.id);
    const installedVersion = Number(info.build);
    if (!channel || !Number.isSafeInteger(installedVersion) || installedVersion < 1) {
      if (run === generation) set({ available: null, checking: false, message: showErrors ? "Updates are not available for this app." : null });
      return;
    }
    const response = await api<unknown>(`/app/android/updates/${channel}`, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10000),
    });
    const empty = !!response && typeof response === "object" && (response as { available?: unknown }).available === false;
    if (!empty && !parseAndroidUpdate(response, channel)) throw new Error("Invalid update information");
    const update = newerAndroidUpdate(response, info.id, installedVersion);
    if (run !== generation || token !== getAuthToken() || origin !== getServerOrigin()) return;
    set({ available: update, checking: false,
      ...(showErrors ? { message: update ? null : "No newer update is available." } : {}) });
  } catch {
    if (run === generation) set({ checking: false, ...(showErrors ? { message: "Could not check for updates. Try again." } : {}) });
  }
}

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
  onAuthContextChange(() => {
    generation++;
    dismissed = null;
    set({ ...initial });
    void checkNativeUpdate();
  });
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  start();
  return () => listeners.delete(listener);
}
export function useNativeUpdate(): UpdateState {
  return useSyncExternalStore(subscribe, () => state);
}
export function useNativeUpdateNotice(): AndroidUpdate | null {
  const update = useNativeUpdate().available;
  return update && update.sha256 !== dismissed ? update : null;
}
export function dismissNativeUpdate(update: AndroidUpdate) {
  dismissed = update.sha256;
  set({});
}

/** The system asks for confirmation; returning or cancelling always leaves a retry in Settings. */
export async function installNativeUpdate(pause: () => void): Promise<void> {
  const update = state.available;
  const token = getAuthToken();
  const origin = getServerOrigin();
  if (!update || !token) { set({ message: "Sign in and check for updates again." }); return; }
  if (!origin.startsWith("https://")) { set({ message: "Updates require an HTTPS server." }); return; }
  set({ installing: true, message: null });
  try {
    pause();
    window.dispatchEvent(new Event("pagehide"));
    await localDB.progress.toArray();
    const { registerPlugin } = await import("@capacitor/core");
    const plugin = registerPlugin<{ installUpdate(options: {
      origin: string; token: string; channel: string; sha256: string; size: number; versionCode: number;
    }): Promise<{ status: "permission" | "installed" | "cancelled" }> }>("SonderAudio");
    const result = await plugin.installUpdate({ origin, token, channel: update.channel, sha256: update.sha256,
      size: update.size, versionCode: update.versionCode });
    if (result.status === "permission") set({ message: "Allow updates from Sonder in Android settings, then return here and retry." });
    else if (result.status === "cancelled") set({ message: "Update cancelled. You can try again whenever you are ready." });
    else set({ message: "Android accepted the update." });
  } catch (error) {
    set({ message: error instanceof Error && error.message ? error.message : "Could not install the update. Try again." });
  } finally {
    set({ installing: false });
  }
}
