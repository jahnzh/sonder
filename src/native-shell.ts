// Capacitor native shell bootstrap (ADR 0028): Preferences hydration/sync, Android hardware Back,
// and dark StatusBar. On web (`!isNativeApp()`), `initNativeShell()` is an instant no-op and no
// Capacitor plugin modules are ever imported or executed.
import {
  hydrateNativeConfig,
  isNativeApp,
  onNativeConfigWrite,
  type NativeConfigKey,
} from "./api-config";
import { registerAudioBackendFactory } from "./audio-backend";
import { registerOfflineBackend } from "./offline-backend";
import { canNavigateBack, goBack } from "./navigation";

const PREF_KEYS: Record<NativeConfigKey, string> = {
  serverOrigin: "sonder-server-origin",
  authToken: "sonder-auth-token",
  deviceId: "sonder-device-id",
};

export type NativeShellPlugins = {
  preferences: {
    get(options: { key: string }): Promise<{ value: string | null }>;
    set(options: { key: string; value: string }): Promise<void>;
    remove(options: { key: string }): Promise<void>;
  };
  app: {
    addListener(
      eventName: "backButton",
      listenerFunc: (event: { canGoBack: boolean }) => void,
    ): Promise<{ remove: () => Promise<void> }>;
    minimizeApp(): Promise<void>;
  };
  statusBar: {
    setStyle(options: { style: unknown }): Promise<void>;
    setBackgroundColor(options: { color: string }): Promise<void>;
    darkStyle: unknown;
  };
  platform?: string;
};

let initialized = false;
let unsubscribeConfig: (() => void) | null = null;

/** Test-only reset for `initNativeShell()`. */
export function resetNativeShellForTesting(): void {
  initialized = false;
  if (unsubscribeConfig) {
    unsubscribeConfig();
    unsubscribeConfig = null;
  }
}

async function loadCapacitorPlugins(): Promise<NativeShellPlugins> {
  const [{ Capacitor }, { Preferences }, { App }, { StatusBar, Style }] = await Promise.all([
    import("@capacitor/core"),
    import("@capacitor/preferences"),
    import("@capacitor/app"),
    import("@capacitor/status-bar"),
  ]);
  return {
    preferences: Preferences,
    app: App,
    statusBar: {
      setStyle: (options) => StatusBar.setStyle(options as { style: typeof Style.Dark }),
      setBackgroundColor: (options) => StatusBar.setBackgroundColor(options),
      darkStyle: Style.Dark,
    },
    platform: Capacitor.getPlatform(),
  };
}

/**
 * Initializes native Capacitor shell integrations before React mounts.
 * No-op on web (`!isNativeApp()`).
 */
export async function initNativeShell(
  pluginsOverride?: NativeShellPlugins,
): Promise<void> {
  if (!isNativeApp() || initialized) return;
  initialized = true;

  const plugins = pluginsOverride ?? (await loadCapacitorPlugins());

  // 1. Hydrate synchronous localStorage mirrors from Capacitor Preferences.
  try {
    const [origin, token, device] = await Promise.all([
      plugins.preferences.get({ key: PREF_KEYS.serverOrigin }),
      plugins.preferences.get({ key: PREF_KEYS.authToken }),
      plugins.preferences.get({ key: PREF_KEYS.deviceId }),
    ]);
    hydrateNativeConfig({
      ...(origin.value ? { serverOrigin: origin.value } : {}),
      ...(token.value ? { authToken: token.value } : {}),
      ...(device.value ? { deviceId: device.value } : {}),
    });
  } catch (error) {
    console.warn("native-shell: failed to hydrate Preferences", error);
  }

  // 2. Mirror subsequent config writes back to Capacitor Preferences.
  unsubscribeConfig = onNativeConfigWrite((key, value) => {
    const prefKey = PREF_KEYS[key];
    const op =
      value === null
        ? plugins.preferences.remove({ key: prefKey })
        : plugins.preferences.set({ key: prefKey, value });
    void op.catch((error) => {
      console.warn(`native-shell: failed to persist ${key}`, error);
    });
  });

  // 3. Configure dark status bar matching Sonder's dark background (#101510).
  try {
    await plugins.statusBar.setStyle({ style: plugins.statusBar.darkStyle });
    await plugins.statusBar.setBackgroundColor({ color: "#101510" });
  } catch (error) {
    console.warn("native-shell: failed to configure StatusBar", error);
  }

  // 4. Wire Android hardware/gesture Back to in-app navigation, minimizing at root.
  try {
    await plugins.app.addListener("backButton", () => {
      if (canNavigateBack()) {
        goBack();
      } else {
        void plugins.app.minimizeApp().catch((error) => {
          console.warn("native-shell: failed to minimize app", error);
        });
      }
    });
  } catch (error) {
    console.warn("native-shell: failed to register backButton listener", error);
  }

  // 5. Register native Android Media3 ExoPlayer audio backend.
  if (plugins.platform === "android") {
    try {
      const { NativeAudioBackend } = await import("./native-audio-backend");
      registerAudioBackendFactory(() => new NativeAudioBackend());
    } catch (error) {
      console.warn("native-shell: failed to register NativeAudioBackend", error);
    }
  }

  // 6. Register native filesystem offline storage backend.
  if (plugins.platform) {
    try {
      const { createNativeOfflineBackend } = await import("./native-offline-backend");
      registerOfflineBackend(await createNativeOfflineBackend());
    } catch (error) {
      console.warn("native-shell: failed to register NativeOfflineBackend", error);
    }
  }
}
