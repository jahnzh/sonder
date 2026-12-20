/** The identities that Android can update in place. The installed package chooses the channel. */
export const ANDROID_UPDATE_PACKAGES = {
  stable: "no.pecori.sonder",
  beta: "no.pecori.sonder.beta",
} as const;
export type AndroidUpdateChannel = keyof typeof ANDROID_UPDATE_PACKAGES;
export type AndroidUpdate = {
  available: true;
  channel: AndroidUpdateChannel;
  packageName: string;
  versionCode: number;
  versionName: string;
  size: number;
  sha256: string;
};

export function androidUpdateChannel(packageName: string): AndroidUpdateChannel | null {
  if (packageName === ANDROID_UPDATE_PACKAGES.stable) return "stable";
  if (packageName === ANDROID_UPDATE_PACKAGES.beta) return "beta";
  return null;
}

/** Treat metadata as untrusted: never construct a path or offer an update from malformed data. */
export function parseAndroidUpdate(value: unknown, channel: AndroidUpdateChannel): AndroidUpdate | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.available !== true || v.channel !== channel || v.packageName !== ANDROID_UPDATE_PACKAGES[channel] ||
      !Number.isSafeInteger(v.versionCode) || (v.versionCode as number) < 1 || (v.versionCode as number) > 2100000000 ||
      typeof v.versionName !== "string" || !v.versionName.trim() || v.versionName.length > 128 ||
      !Number.isSafeInteger(v.size) || (v.size as number) < 1 || (v.size as number) > 500 * 1024 * 1024 ||
      typeof v.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(v.sha256)) return null;
  return {
    available: true, channel, packageName: v.packageName as string, versionCode: v.versionCode as number,
    versionName: v.versionName, size: v.size as number, sha256: v.sha256,
  };
}

/** Ignore old, equal, malformed, or cross-channel metadata. */
export function newerAndroidUpdate(value: unknown, packageName: string, installedVersion: number): AndroidUpdate | null {
  const channel = androidUpdateChannel(packageName);
  if (!channel || !Number.isSafeInteger(installedVersion) || installedVersion < 1) return null;
  const update = parseAndroidUpdate(value, channel);
  return update && update.versionCode > installedVersion ? update : null;
}
