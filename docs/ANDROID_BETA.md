# Sonder Beta on Android

Sonder Beta installs beside the stable app as `no.pecori.sonder.beta`. It has a different label and icon, its own app data and a separate test signing identity. Its first launch has no server selected; enter the address of an isolated test server before signing in. Use disposable test credentials and data while testing.

## Building a bundled beta

Run builds in a private scratch checkout on the approved, leased Android build host. Install dependencies there with `npm ci`, then build and sync the beta web bundle before assembling the unsigned Android package:

```sh
VITE_SONDER_ANDROID_BETA=1 npm run build
npx cap sync android
cd android
SONDER_ANDROID_BETA=1 SONDER_VERSION_CODE=1 ./gradlew --no-daemon assembleBeta
```

Use a higher `SONDER_VERSION_CODE` for each later beta update. Gradle refuses a beta package if the synced web bundle was not built for beta, and it refuses inherited stable release signing variables. The output is unsigned; align and sign it with the persistent **beta-only** keystore before installing it. Never use the stable release keystore or release publishing command for beta.

Keep the beta keystore and its password outside the checkout, restrict access to them, and keep a protected backup. Android requires the same signing identity for an in-place update. If the beta identity is lost or changes, stop and decide how to recover rather than silently replacing it or uninstalling the app.

The incremental build and selected-device updater and private live reload are tracked separately. Until they are ready, install only on an explicitly selected, already-authorized test device, and do not expose ADB or a development server publicly.
