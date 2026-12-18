// Settings › App (board SettingsApp.dc.html): Version, Updates (the update notice's own check), Installed or
// Install, optional Android APK download (web only), and Reset this device.
import { useEffect, useState } from "react";
import { DeviceResetRow } from "../../components/DeviceReset";
import { isNativeApp } from "../../api-config";
import { claimUpdateNotice, reloadForUpdate, runningBuild, useAvailableUpdate } from "../../app-update";
import { api } from "../../lib";
import { usePlayer } from "../../player";
import { bytes } from "../../size-format";
import { Button } from "../../parts/Button";
import { Group } from "../../parts/Group";
import { Row } from "../../parts/Row";

type Notify = (text: string, error?: boolean) => void;
type AndroidAppStatus =
  | { available: false }
  | { available: true; filename: string; size: number; updatedAt: string };

export const INSTALL_BY_MENU = "Use your browser’s menu to install Sonder.";

/** Whether this tab is the installed app (a home-screen or desktop app window). */
export function runsInstalled(): boolean {
  return matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

function formatUpdatedDate(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function androidAppDetail(app: Extract<AndroidAppStatus, { available: true }>): string {
  const updated = formatUpdatedDate(app.updatedAt);
  return updated ? `${bytes(app.size)} · Updated ${updated}` : bytes(app.size);
}

export function AppPage({ installable, onInstall, notify }: { installable: boolean; onInstall: () => void; notify: Notify }) {
  const update = useAvailableUpdate();
  const player = usePlayer();
  const [reloading, setReloading] = useState(false);
  const [androidApp, setAndroidApp] = useState<AndroidAppStatus | null>(null);
  const installed = runsInstalled();
  // The Updates row has its own Reload: the shell's update notice stays away while this page shows (#733).
  useEffect(() => claimUpdateNotice(), []);
  useEffect(() => {
    if (isNativeApp()) return;
    const controller = new AbortController();
    api<AndroidAppStatus>("/app/android", { signal: controller.signal })
      .then((status) => {
        if (!controller.signal.aborted) setAndroidApp(status);
      })
      .catch((error) => {
        if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
        console.warn("Failed to check Android app availability:", error);
      });
    return () => controller.abort();
  }, []);
  return (
    <>
      <Group caption="This app" note={!installed && !installable ? INSTALL_BY_MENU : undefined}>
        <Row label="Version" value={runningBuild()} />
        {update ? (
          <Row
            label="Updates"
            value="An update is ready"
            control={
              <Button
                kind="primary"
                disabled={reloading}
                onClick={() => {
                  setReloading(true);
                  void reloadForUpdate(() => {
                    if (player.playing) player.toggle();
                  }).catch(() => setReloading(false));
                }}
              >
                {reloading ? "Reloading…" : "Reload"}
              </Button>
            }
          />
        ) : (
          <Row label="Updates" value="Up to date" />
        )}
        {installed ? (
          <Row label="Installed" value="On this device" />
        ) : installable ? (
          <Row
            label="Installed"
            value="No"
            control={
              <Button kind="secondary" onClick={onInstall}>
                Install
              </Button>
            }
          />
        ) : (
          <Row label="Installed" value="No" />
        )}
      </Group>
      {androidApp?.available && (
        <Group label="Android app">
          <Row
            label="Android app"
            detail={androidAppDetail(androidApp)}
            control={
              <a
                className="part-button type-label"
                data-kind="secondary"
                href="/api/app/android.apk"
                download="sonder-android.apk"
              >
                Download APK
              </a>
            }
          />
        </Group>
      )}
      <Group label="Reset">
        <DeviceResetRow notify={notify} />
      </Group>
    </>
  );
}
