# Android release signing

The Android app (`android/`, app id `no.pecori.sonder`) is sideloaded: Settings › App serves
`DATA_DIR/sonder-android.apk`. A release build is signed with Sonder's own release key so each
newer APK installs over the one on the phone.

## The key

- Keystore: `~/.config/sonder/android-release/sonder-release.p12` on andi (PKCS12, RSA 4096,
  valid 30 years, alias `sonder-release`), with its passwords in `keystore.properties` beside it.
  The directory is mode 700, the files 600. Neither is in any git repository; `.gitignore` and
  `android/.gitignore` refuse `*.p12`, `*.jks`, `*.keystore` and `keystore.properties`.
- **Back it up** (owner step): copy both files from that directory to the password manager or an
  offline encrypted backup. Android installs an update only when it is signed with the same key:
  if the key is lost, the next APK cannot update the app, and every phone must uninstall it (losing
  its downloads and settings) and install afresh.
- The same key is in the GitHub secrets `SONDER_KEYSTORE_BASE64` (the keystore, base64),
  `SONDER_KEYSTORE_PASSWORD`, `SONDER_KEY_ALIAS` and `SONDER_KEY_PASSWORD`.

## How the build finds it

`android/app/build.gradle` signs the release build type when it finds a key, in this order:

1. `SONDER_KEYSTORE_FILE`, `SONDER_KEYSTORE_PASSWORD`, `SONDER_KEY_ALIAS`, `SONDER_KEY_PASSWORD`;
2. the properties file named by `SONDER_KEYSTORE_PROPERTIES` (`storeFile`, `storePassword`,
   `keyAlias`, `keyPassword`);
3. an untracked `android/keystore.properties`.

Without any of them `assembleRelease` makes an unsigned APK and debug builds are unchanged.

`versionCode` is the commit count of the checkout (`git rev-list --count HEAD`, or
`SONDER_VERSION_CODE` when the build has no git history); `versionName` is `package.json`'s version
plus that count, e.g. `0.1.0.2537`. A build from a later main commit therefore always installs over
an earlier one.

## Building

```bash
scripts/build-android-release.sh [--install] [<commit>]
```

It builds the committed revision on lisa (like the debug builds): `git archive`, `npm ci`,
`npm run build`, `npx cap sync android`, then `./gradlew assembleRelease` with the keystore copied
into a mode-700 directory on lisa's tmpfs `/tmp`, removed when the build ends. It prints the
certificate's SHA-256 from `apksigner verify --print-certs`, copies the APK to
`artifacts/android/sonder-<versionCode>-<sha>.apk`, and with `--install` replaces
`/home/jahn/audiobook_streamer/data/sonder-android.apk`.

The `Build Android APK` workflow (`.github/workflows/mobile-android.yml`, run by hand or by a
`mobile-android-v*` tag) also builds the signed APK when the secrets are set and uploads it as the
`sonder-android-release-apk` artifact.

## From the debug build

The first APKs were debug-signed. Android refuses to install a release-signed APK over a
debug-signed one ("App not installed" / signatures conflict), so the phone must uninstall the debug
app once before installing the first release APK. Every later release APK updates in place.
