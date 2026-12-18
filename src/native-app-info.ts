// The Android app's own version (Capacitor App.getInfo: versionName and versionCode), for Settings › App on the
// native shell (ADR 0028). On web nothing is loaded: the hook stays null and no Capacitor module is imported.
import { useEffect, useState } from "react";
import { isNativeApp } from "./api-config";
import { nativeVersionLine, type NativeAppInfo } from "./settings-list";

let cached: Promise<NativeAppInfo | null> | null = null;

function loadInfo(): Promise<NativeAppInfo | null> {
  cached ??= import("@capacitor/app")
    .then(({ App }) => App.getInfo())
    .then((info) => ({ version: info.version, build: info.build }))
    .catch((error) => {
      console.warn("native-app-info: failed to read the app version", error);
      cached = null;
      return null;
    });
  return cached;
}

/** "1.0 (3)" in the Android app; null on web and until the shell answers. */
export function useNativeVersion(): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    if (!isNativeApp()) return;
    let live = true;
    void loadInfo().then((info) => {
      if (live && info) setLine(nativeVersionLine(info));
    });
    return () => {
      live = false;
    };
  }, []);
  return line;
}
