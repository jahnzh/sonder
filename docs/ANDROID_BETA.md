# Sonder Beta on Android

Sonder Beta installs beside the stable app as `no.pecori.sonder.beta`. It has a different label and icon, its own app data and a separate test signing identity. Its first launch has no server selected; enter the address of an isolated test server before signing in. Use disposable test credentials and data while testing.

## Building a bundled beta

Run builds in a private scratch checkout on the approved, leased Android build host. Install dependencies there with `npm ci`, and set `SONDER_BETA_VERSION_CODE` to a number higher than the installed beta version. Build and sync the beta web bundle before assembling the unsigned Android package:

```sh
VITE_SONDER_ANDROID_BETA=1 npm run build
npx cap sync android
cd android
SONDER_ANDROID_BETA=1 SONDER_VERSION_CODE="$SONDER_BETA_VERSION_CODE" ./gradlew --no-daemon assembleBeta
```

Gradle refuses a beta package if the synced web bundle was not built for beta, and it refuses inherited stable release signing variables. The output is unsigned; align and sign it with the persistent **beta-only** keystore before installing it. Never use the stable release keystore or release publishing command for beta.

Keep the beta keystore and its password outside the checkout, restrict access to them, and keep a protected backup. Android requires the same signing identity for an in-place update. If the beta identity is lost or changes, stop and decide how to recover rather than silently replacing it or uninstalling the app.

The beta build disables Capacitor's native logging even though the private beta is debuggable. The beta flag also removes the stable app variants from its Gradle task graph; an aggregate beta `assemble` produces beta only. Gradle checks a seal over the complete synced web bundle and refuses stale or mixed assets. Capacitor sync uses a shared assets directory, so stable packaging refuses a synced beta bundle; build the ordinary web bundle and run `npx cap sync android` again before building stable.

## Incremental builds and updates

The command builds on leased lisa. Building alone does not access ADB or a device:

```sh
SONDER_BETA_SCRATCH=/mnt/usb_4t_1/private/scratch \
  bash scripts/android-beta-update.sh --build-only /mnt/usb_4t_1/private/beta-next.apk
```

To opt in to an in-place update, explicitly select an already-authorized device. The ADB server must listen only on loopback, with tracing disabled. Save the intended ADB transport in a mode-600 file on private external storage, then create a separate private selection file:

```sh
node scripts/android-beta-device.mjs select /private/transport /private/selection
```

The command checks the existing authorization and saves a private device identity without displaying it. It does not install or authorize anything. To build and update that selected beta, choose an existing private scratch directory and a new APK output path on the approved external volume:

```sh
SONDER_BETA_SCRATCH=/mnt/usb_4t_1/private/scratch \
  bash scripts/android-beta-update.sh --update /private/selection /mnt/usb_4t_1/private/beta-next.apk
```

For first initialization only, append `--initialize /mnt/usb_4t_1/private/previous-beta.apk` to either command. For an existing signing state created before independent version history was added, use `--adopt-history` once with the newest known beta APK; it must be signed with the persistent beta identity and at least as new as the current counter. The host keeps an independent high-water record under its private user state, separate from the signing directory. Back up that history independently and never replace it with an older copy. Missing, corrupt or rolled-back state stops the build; investigate and recover from verified history rather than reinitializing it.

The command checks the exact indexed source list for signing material before creating or transferring its archive, reuses the private build caches, and allocates a newer version. An update also verifies the package and signer, rechecks the selected device, and installs with data retained. New source files must be added to Git's index before building; edits to tracked files are included. If any check fails, it stops without uninstalling or clearing an app. Never select a personal device for an update until its owner has explicitly authorized that update.

## Private live editing

With the live-capable beta already installed on an explicitly selected, authorized device, start a private session from the external checkout:

```sh
SONDER_BETA_SCRATCH=/mnt/usb_4t_1/private/scratch \
  node scripts/android-beta-live.mjs --device /private/selection
```

The session verifies the installed beta signer, starts loopback-only development and disposable API services, and uses ADB reverse only for that selection. It prints the fixture server address and disposable account. Use only those fixture credentials and data. Live editing runs in a separate process with a temporary WebView profile and session-only preferences, so it does not use the bundled beta account. Live saves and native audio use disposable session-only data; they do not use bundled files or playback state. Android 9 or later is required; if isolation or bridge restrictions cannot be established, the bundled app opens instead. New or changed source files must be in Git's index for the private source check. Press Ctrl+C to stop the session; the beta returns to its bundled app when the relay disconnects. If the command reports incomplete device or host cleanup, inspect the owned session before starting another.

Live sessions use a private, crash-released lock on the external volume for the selected device. Restart with the same scratch directory to recover a confirmed interrupted session; if ownership or an ADB operation cannot be verified, the command stops and preserves the record for inspection.

Private live reload is tracked separately. Do not expose ADB or a development server publicly.

## Verification

In a leased, isolated build checkout after syncing beta assets, run `SONDER_BETA_ISOLATED_CHECKOUT=1 bash tests/android-beta-variants.sh` with a private `TMPDIR`. It checks the actual Gradle task graph and APK as well as signing and stale-asset refusal cases. The ordinary focused tests are `npx tsx --test tests/android-beta-assets.test.mjs tests/api-config.test.ts tests/native-shell.test.ts`.

For a full packaging regression, create a disposable leased checkout with its own build outputs and a `.sonder-beta-isolated-test-checkout` marker, then run `SONDER_BETA_ISOLATED_CHECKOUT=1 bash tests/android-beta-stable-isolation.sh` with a private `TMPDIR`. It generates a disposable signing key, runs the beta sync, checks that stable packaging refuses it, then syncs and inspects actual stable fixture APKs.

`tests/android-beta-emulator.py` requires an explicitly selected disposable emulator on its own loopback-only ADB server. Pass its ADB and console ports, the stable fixture, an older beta fixture and a newer beta APK with the same signer; `--help` lists the arguments. It seeds synthetic stable data, verifies in-place beta retention, and checks login and native playback logs with synthetic canaries. Use an older logging-enabled beta only as the emulator's positive control; never sign into it with a real account.
