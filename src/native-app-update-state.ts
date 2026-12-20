import { androidUpdateChannel, newerAndroidUpdate, parseAndroidUpdate, type AndroidUpdate, type AndroidUpdateChannel } from "./android-update-contract";

export type UpdateState = { available: AndroidUpdate | null; checking: boolean; installing: boolean; message: string | null };
export type NativeUpdateDependencies = {
  isAndroid: () => boolean;
  context: () => { token: string | null; origin: string };
  appInfo: () => Promise<{ id: string; build: string }>;
  request: (context: { token: string; origin: string }, channel: AndroidUpdateChannel) => Promise<Response>;
  unauthorized: () => void;
  flushProgress: () => Promise<unknown>;
  install: (options: { origin: string; token: string; channel: string; sha256: string; size: number; versionCode: number }) =>
    Promise<{ status: "permission" | "installed" | "cancelled" }>;
};
const initial = (): UpdateState => ({ available: null, checking: false, installing: false, message: null });
const NO_UPDATE = "No newer update is available.";

/** The store owns all async operations and checks their captured session before applying any side effect. */
export function createNativeUpdateStore(deps: NativeUpdateDependencies) {
  let state = initial();
  let generation = 0;
  let dismissed: string | null = null;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const authChanged = () => { generation++; dismissed = null; set(initial()); };
  const check = async (showErrors = false): Promise<void> => {
    if (!deps.isAndroid()) return;
    const { token, origin } = deps.context();
    const run = ++generation;
    const current = () => {
      const now = deps.context();
      return run === generation && now.token === token && now.origin === origin;
    };
    if (!token || !origin) { set({ available: null, checking: false }); return; }
    if (!origin.startsWith("https://")) {
      set({ available: null, checking: false, ...(showErrors ? { message: "Updates require an HTTPS server." } : {}) });
      return;
    }
    set({ checking: true, ...(showErrors ? { message: null } : {}) });
    try {
      const info = await deps.appInfo();
      if (!current()) return;
      const channel = androidUpdateChannel(info.id);
      const installedVersion = Number(info.build);
      if (!channel || !Number.isSafeInteger(installedVersion) || installedVersion < 1) {
        set({ available: null, checking: false, message: showErrors ? "Updates are not available for this app." : null });
        return;
      }
      const response = await deps.request({ token, origin }, channel);
      if (!current()) return;
      if (response.status === 401) deps.unauthorized();
      if (!response.ok) throw new Error("Update check refused");
      const result: unknown = await response.json();
      if (!current()) return;
      const empty = !!result && typeof result === "object" && (result as { available?: unknown }).available === false;
      if (!empty && !parseAndroidUpdate(result, channel)) throw new Error("Invalid update information");
      const update = newerAndroidUpdate(result, info.id, installedVersion);
      set({ available: update, checking: false,
        ...(showErrors ? { message: update ? null : NO_UPDATE } : update && state.message === NO_UPDATE ? { message: null } : {}) });
    } catch {
      if (current()) set({ checking: false, ...(showErrors ? { message: "Could not check for updates. Try again." } : {}) });
    }
  };
  const install = async (pause: () => void): Promise<void> => {
    if (state.installing) return;
    const update = state.available;
    const { token, origin } = deps.context();
    if (!update || !token) { set({ message: "Sign in and check for updates again." }); return; }
    if (!origin.startsWith("https://")) { set({ message: "Updates require an HTTPS server." }); return; }
    const sameSession = () => { const now = deps.context(); return token === now.token && origin === now.origin; };
    set({ installing: true, message: null });
    try {
      pause();
      // The page is still active while downloading: do not emit pagehide and stop active Keep saves.
      await deps.flushProgress();
      if (!sameSession()) return;
      const result = await deps.install({ origin, token, channel: update.channel, sha256: update.sha256,
        size: update.size, versionCode: update.versionCode });
      if (!sameSession()) return;
      if (result.status === "permission") set({ message: "Allow updates from Sonder in Android settings, then return here and retry." });
      else if (result.status === "cancelled") set({ message: "Update cancelled. You can try again whenever you are ready." });
      else set({ message: "Android accepted the update." });
    } catch (error) {
      if (!sameSession()) return;
      if (error && typeof error === "object" && "code" in error && error.code === "UPDATE_SUPERSEDED") {
        set({ available: null });
        await check(true);
        if (sameSession() && state.available) {
          set({ message: state.available.sha256 !== update.sha256
            ? "A newer update is available. Tap Update to prepare it."
            : "The update package is unavailable. Check again and retry." });
        }
      } else {
        set({ message: error instanceof Error && error.message ? error.message : "Could not install the update. Try again." });
      }
    } finally {
      if (sameSession()) set({ installing: false });
    }
  };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    notice: () => state.available && state.available.sha256 !== dismissed ? state.available : null,
    dismiss: (update: { sha256: string }) => { dismissed = update.sha256; set({}); },
    check, install, authChanged,
  };
}
