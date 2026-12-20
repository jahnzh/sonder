// Settings as a list (spec #572, "Settings"; boards Settings.dc.html, DesktopSettings.dc.html): which rows each
// account sees, in which group, and the value each row shows. Pure: plain data in, rows out, for the unit tests.
import type { Route, SettingsPage } from "./routes";
import type { Appearance } from "./appearance";
import { formatSpeed } from "./playback-speed";
import { freeSpace } from "./settings-server";

export type SettingsListInput = {
  user: { username: string; role: "admin" | "user" };
  /** `GET /api/settings`, null until it answers. */
  settings: {
    torboxConfigured: boolean;
    prowlarrConfigured?: boolean;
    mamConfigured?: boolean;
    storage?: { connected: boolean; usedBytes: number | null; totalBytes: number | null } | null;
  } | null;
  appearance: Pick<Appearance, "preset" | "colors">;
  /** The default speed in use. */
  speed: number;
  /** How many accounts the server has; null until the administrator's list answers. */
  accounts: number | null;
  /** The app runs installed (standalone). */
  installed: boolean;
  /** The Android app (Capacitor native shell): App shows its version, not Install. */
  native?: boolean;
  /** The Android app's version line ("1.0 (3)"), null until the shell answers. */
  nativeVersion?: string | null;
};
export type SettingsRow = { page: SettingsPage; label: string; value: string };
export type SettingsGroup = { caption: "Personal" | "Server" | "This device"; rows: SettingsRow[] };

export const PAGE_TITLES: Record<SettingsPage, string> = {
  account: "Account",
  appearance: "Appearance",
  playback: "Playback",
  feedback: "Feedback",
  connections: "Connections",
  users: "Users",
  library: "Library and storage",
  app: "App",
  keyboard: "Keyboard shortcuts",
};

/** Keyboard shortcuts' back button names Playback, its parent (#614); the list's own pages keep "Back to Settings". */
export function keyboardBackNamed(route: Route): string | null {
  return route.name === "settings-page" && route.page === "playback" ? PAGE_TITLES.playback : null;
}

export const PRESET_NAMES: Record<Appearance["preset"], string> = {
  forest: "Forest",
  charcoal: "Charcoal",
  amoled: "AMOLED",
  contrast: "High contrast",
  light: "Light",
  system: "System",
};

/** The theme as the Appearance row and the Theme picker name it: a preset, or Custom colours over one. */
export function themeName(appearance: Pick<Appearance, "preset" | "colors">): string {
  return Object.values(appearance.colors ?? {}).some(Boolean) ? "Custom colours" : PRESET_NAMES[appearance.preset];
}

/** The Android app's versionName and versionCode (Capacitor App.getInfo). */
export type NativeAppInfo = { version: string; build: string };

/** The Android app's version as Settings › App shows it: "1.0 (3)", or the name alone when the build repeats it. */
export function nativeVersionLine(info: NativeAppInfo): string {
  const version = info.version.trim();
  const build = info.build.trim();
  if (!build || build === version) return version;
  return version ? `${version} (${build})` : build;
}

/** What This device's App value says: the Android app's version, else whether the web app is installed. */
export function appValue(input: Pick<SettingsListInput, "installed" | "native" | "nativeVersion">): string {
  if (input.native) return input.nativeVersion ?? "";
  return input.installed ? "Installed" : "Install";
}

/** The server as the Android app's Account page names it: its address without the https:// every server has. */
export function serverName(origin: string): string {
  return origin.replace(/^https:\/\//i, "");
}

/** The services connected, as the administrator's Connections row says them. */
export function connectionsValue(settings: SettingsListInput["settings"]): string {
  if (!settings) return "";
  const names = [settings.torboxConfigured && "TorBox", settings.prowlarrConfigured && "Prowlarr", settings.mamConfigured && "MyAnonamouse"];
  const connected = names.filter((name): name is string => !!name);
  return connected.length ? connected.join(", ") : "Not connected";
}

/** The free space on the media drive, when the server reports its sizes. */
export function storageValue(settings: SettingsListInput["settings"]): string {
  const storage = settings?.storage;
  if (!storage) return "";
  if (!storage.connected) return "Not connected";
  return freeSpace(storage) ?? "";
}

export function settingsList(input: SettingsListInput): SettingsGroup[] {
  const admin = input.user.role === "admin";
  const personal: SettingsRow[] = [
    { page: "account", label: PAGE_TITLES.account, value: `${input.user.username} · ${admin ? "Admin" : "User"}` },
    { page: "appearance", label: PAGE_TITLES.appearance, value: themeName(input.appearance) },
    { page: "playback", label: PAGE_TITLES.playback, value: `${formatSpeed(input.speed)}×` },
    { page: "feedback", label: PAGE_TITLES.feedback, value: "" },
  ];
  const connections: SettingsRow = { page: "connections", label: PAGE_TITLES.connections, value: connectionsValue(input.settings) };
  const device: SettingsGroup = {
    caption: "This device",
    rows: [{ page: "app", label: PAGE_TITLES.app, value: appValue(input) }],
  };
  // Connections has nothing of anyone else's since Hardcover went (#721 part d): it is the administrator's.
  if (!admin) return [{ caption: "Personal", rows: personal }, device];
  return [
    { caption: "Personal", rows: personal },
    {
      caption: "Server",
      rows: [
        connections,
        {
          page: "users",
          label: PAGE_TITLES.users,
          value: input.accounts === null ? "" : `${input.accounts} account${input.accounts === 1 ? "" : "s"}`,
        },
        { page: "library", label: PAGE_TITLES.library, value: storageValue(input.settings) },
      ],
    },
    device,
  ];
}
