// Settings › App (board SettingsApp.dc.html): Version, Updates (the update notice's own check), Installed or
// Install, optional Android APK download (web only), and Reset this device. In the Android app (ADR 0028) the page
// shows the app's own version and the web build it carries. Native updates use the installed package's channel.
import { useEffect, useState } from "react";
import { DeviceResetRow } from "../../components/DeviceReset";
import { isNativeApp } from "../../api-config";
import { claimUpdateNotice, reloadForUpdate, runningBuild, useAvailableUpdate } from "../../app-update";
import { api } from "../../lib";
import { useNativeVersion } from "../../native-app-info";
import { checkNativeUpdate, installNativeUpdate, isAndroidUpdateApp, useNativeUpdate } from "../../native-app-update";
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

export function AppPage(props: { installable: boolean; onInstall: () => void; notify: Notify }) {
  return isNativeApp() ? <NativeAppPage /> : <WebAppPage {...props} />;
}

/** The Android app's page: its version (versionName and versionCode) and the web build inside it. */
function NativeAppPage() {
  const version = useNativeVersion();
  const update = useNativeUpdate();
  const player = usePlayer();
  useEffect(() => claimUpdateNotice(), []);
  return (
    <Group caption="This app" note={update.message ?? undefined}>
      <Row label="Version" value={version ?? ""} />
      <Row label="Build" value={runningBuild()} />
      {isAndroidUpdateApp() && <>
        <Row label="Updates" value={update.available ? `Version ${update.available.versionName} is ready` : "Check for an update"}
          control={update.available ? (
            <Button kind="primary" disabled={update.installing} onClick={() => void installNativeUpdate(() => { if (player.playing) player.toggle(); })}>
              {update.installing ? "Preparing…" : "Update"}
            </Button>
          ) : undefined} />
        <Row label="Check for updates" control={
          <Button kind="secondary" disabled={update.checking || update.installing} onClick={() => void checkNativeUpdate(true)}>
            {update.checking ? "Checking…" : "Check"}
          </Button>
        } />
      </>}
    </Group>
  );
}

function WebAppPage({ installable, onInstall, notify }: { installable: boolean; onInstall: () => void; notify: Notify }) {
  const update = useAvailableUpdate();
  const player = usePlayer();
  const [reloading, setReloading] = useState(false);
  const [androidApp, setAndroidApp] = useState<AndroidAppStatus | null>(null);
  const installed = runsInstalled();
  // The Updates row has its own Reload: the shell's update notice stays away while this page shows (#733).
  useEffect(() => claimUpdateNotice(), []);
  useEffect(() => {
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
