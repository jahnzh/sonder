import { androidUpdateChannel, newerAndroidUpdate, parseAndroidUpdate, type AndroidUpdate, type AndroidUpdateChannel } from "./android-update-contract";

export type UpdateState = {
  available: AndroidUpdate | null;
  /** The replaced notice remains visible as a check action until discovery succeeds. */
  retryNotice: AndroidUpdate | null;
  checking: boolean;
  installing: boolean;
  message: string | null;
};
/** A replaced release can only be checked again; its stale APK must not be installed. */
export function nativeUpdateAction(state: Pick<UpdateState, "available" | "checking" | "installing">) {
  if (!state.available) return { kind: "check" as const, label: state.checking ? "Checking…" : "Retry check", disabled: state.checking || state.installing };
  return { kind: "install" as const, label: state.installing ? "Preparing…" : "Update app", disabled: state.installing };
}
export type NativeUpdateDependencies = {
  isAndroid: () => boolean;
  context: () => { token: string | null; origin: string };
  appInfo: () => Promise<{ id: string; build: string }>;
  request: (context: { token: string; origin: string }, channel: AndroidUpdateChannel) => Promise<Response>;
  unauthorized: () => void;
  checkpointReaders: () => Promise<void>;
  install: (options: { origin: string; token: string; channel: string; sha256: string; size: number; versionCode: number }) =>
    Promise<{ status: "permission" | "installed" | "cancelled" }>;
};
const initial = (): UpdateState => ({ available: null, retryNotice: null, checking: false, installing: false, message: null });
const NO_UPDATE = "No newer update is available.";

/** The store owns all async operations and checks their captured session before applying any side effect. */
export function createNativeUpdateStore(deps: NativeUpdateDependencies) {
  let state = initial();
  let generation = 0;
  let installGeneration = 0;
  let dismissed: string | null = null;
  let checkMessage = false;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const authChanged = () => { generation++; installGeneration++; dismissed = null; checkMessage = false; set(initial()); };
  const check = async (showErrors = false): Promise<void> => {
    if (!deps.isAndroid()) return;
    const { token, origin } = deps.context();
    const run = ++generation;
    const current = () => {
      const now = deps.context();
      return run === generation && now.token === token && now.origin === origin;
    };
    if (!token || !origin) { set({ available: null, retryNotice: null, checking: false }); return; }
    if (!origin.startsWith("https://")) {
      if (showErrors) checkMessage = true;
      set({ available: null, checking: false, ...(showErrors ? { message: "Updates require an HTTPS server." } : {}) });
      return;
    }
    if (showErrors) checkMessage = false;
    set({ checking: true, ...(showErrors ? { message: null } : {}) });
    try {
      const info = await deps.appInfo();
      if (!current()) return;
      const channel = androidUpdateChannel(info.id);
      const installedVersion = Number(info.build);
      if (!channel || !Number.isSafeInteger(installedVersion) || installedVersion < 1) {
        checkMessage = showErrors;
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
      const unchanged = !!update && state.retryNotice?.sha256 === update.sha256;
      const message = unchanged ? "The update package is unavailable. Check again and retry."
        : showErrors ? (update ? null : NO_UPDATE) : checkMessage ? null : state.message;
      checkMessage = unchanged || (showErrors && !update);
      set({ available: unchanged ? null : update, retryNotice: unchanged ? state.retryNotice : null, checking: false, message });
    } catch {
      if (current()) {
        if (showErrors) checkMessage = true;
        set({ checking: false, ...(showErrors ? { message: "Could not check for updates. Try again." } : {}) });
      }
    }
  };
  const install = async (checkpointPlayback: () => Promise<void>): Promise<void> => {
    if (state.installing) return;
    const update = state.available;
    const { token, origin } = deps.context();
    if (!update || !token) { set({ message: "Sign in and check for updates again." }); return; }
    if (!origin.startsWith("https://")) { set({ message: "Updates require an HTTPS server." }); return; }
    const sameSession = () => { const now = deps.context(); return token === now.token && origin === now.origin; };
    const run = ++installGeneration;
    checkMessage = false;
    set({ installing: true, message: null });
    try {
      // Checkpoint only the player and reader. The page is still active, so Keep must not receive pagehide.
      await checkpointPlayback();
      if (!sameSession()) return;
      await deps.checkpointReaders();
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
        set({ available: null, retryNotice: update });
        await check(true);
        if (sameSession() && state.available)
          set({ message: "A newer update is available. Tap Update to prepare it." });
      } else {
        set({ message: error instanceof Error && error.message ? error.message : "Could not install the update. Try again." });
      }
    } finally {
      if (run === installGeneration) set({ installing: false });
    }
  };
  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    notice: () => {
      const update = state.available ?? state.retryNotice;
      return update && update.sha256 !== dismissed ? update : null;
    },
    dismiss: (update: { sha256: string }) => { dismissed = update.sha256; set({}); },
    check, install, authChanged,
  };
}
