# Android release signing

The Android app (`android/`, app id `no.pecori.sonder`) is sideloaded: Settings › App serves the stable channel's
published APK, or `DATA_DIR/sonder-android.apk` before the first channel publication. A release build is signed with
Sonder's own release key so each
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

After the Android change has landed on main and passed its usual checks, run this on andi:

```bash
scripts/build-android-release.sh --install
```

The command fetches main, builds its committed tip and atomically replaces the APK served at
`/api/app/android.apk`; it does not deploy or restart the server. On the phone, open that link in a
browser signed in to Sonder, open the downloaded APK, and confirm Android's update prompt. The link
can be bookmarked. Android retains the app's data when its existing release-signed installation is
updated in place.

An explicit commit may be supplied after `--install`, but it must already be in the freshly fetched
main history. The command refuses a different package or signing certificate and requires a higher
versionCode than the APK already served, unless retrying the exact same signed APK. A branch-only update could have a higher commit count than
the next main release, so it cannot be published this way. For example, after `701b4d75` has been
reviewed, checked and merged, run the command above to build the merged main tip. Without
`--install`, the command builds the requested commit (or `HEAD`) without changing the served APK;
this is useful for testing and does not make an unmerged commit safe to install on the owner's phone.

The signing host needs Node 24, a JDK (Java 21 is used by CI), and Android SDK Build Tools 35 or newer containing
`apksigner`, `aapt` and `zipalign`. Set `JAVA_HOME` and `ANDROID_HOME` if they are not on the normal
paths, or set `SONDER_ANDROID_BUILD_TOOLS` to the build-tools directory. The existing
`SONDER_ANDROID_SIGNING_DIR` selects the directory containing `keystore.properties`; its key stays
on the signing host. An existing signed APK at the target is required for the certificate and
version comparison. `SONDER_APK_TARGET` and `SONDER_ANDROID_OUTPUT_DIR` override the served path
and the local artifact directory, respectively, for isolated tests.

A trusted user-local JDK and SDK work without a system installation. For example, after placing
verified tools under `~/.local/share/sonder/android-tools`, set `JAVA_HOME` to its JDK directory and
`SONDER_ANDROID_BUILD_TOOLS` to its SDK build-tools directory when running the command. Those paths
are not created automatically.

The command sends a committed `git archive` to lisa, reuses its own locked checkout and dependency
cache, runs `npm ci` when the lockfile or runtime changes, then runs the same `npm run build`,
`npx cap sync android` and release assembly. Gradle uses a private cache with two workers;
the first build fills that cache, and the checkout is not cleaned between builds. The build runs
without reusing a daemon from an older invocation; source synchronization, npm, Capacitor and Gradle
run inside the current build's transient systemd scope. This needs a working user systemd manager
and cgroup task accounting on the host.
Cleanup sends TERM, then KILL if necessary, to that build's verified scope and checks that it is
empty; it does not signal older scopes or unrelated processes. Only the unsigned APK returns to andi: it is aligned,
signed using the local properties, and checked with `apksigner` and `aapt` before publication.
The signed copy is kept at `artifacts/android/sonder-<versionCode>-<sha>.apk`. The command checks
andi-ops resources and holds its `lisa-busy` lease while building, including when lisa is named by
an SSH alias. It refuses to build while an Android emulator is running there. The repository's
emulator launcher acquires that same lease before preflight and SDK setup on lisa; separately launched
emulators must coordinate with it too. The whole command is capped at 90 minutes and the remote
build has time reserved for cleanup. Before transferring source, a build also creates
`/home/jahn/sonder-ci-tmp/android-release-active` on lisa. Both build and emulator startup refuse
while that guard exists, including after the lease expires or an SSH connection is lost; they also
refuse an existing default-cache `cleanup-pending` marker from an earlier version. If cleanup cannot
be confirmed, acquire the shared lease and inspect the guard owner, the remote staging directory's
`scope.*` records, their systemd cgroups, and any unfinished transfer before removing the guard and
any `cleanup-pending` marker by hand. Do not remove either until all of that build's processes have
actually exited. A stale guard can therefore require manual inspection after a crash.
`SONDER_ANDROID_HOST` and `SONDER_ANDROID_REMOTE_BASE` choose the build host and the location of its
isolated reusable checkout. Before contacting the build host, the command refuses tracked signing
files in the requested commit, including files marked export-ignore; the remote build also refuses
unexpected signing files in either its source archive or cache before synchronizing them.

The build host must be trusted: signature, package and version checks do not prove the returned APK
contains the requested source. The web build embeds a timestamp, so two builds of the same commit
can have different APK hashes; compare behavior and provenance rather than expecting byte-identical
output.

The `Build Android APK` workflow (`.github/workflows/mobile-android.yml`, run by hand or by a
`mobile-android-v*` tag) also builds the signed APK when the secrets are set and uploads it as the
`sonder-android-release-apk` artifact.

## From the debug build

The first APKs were debug-signed. Android refuses to install a release-signed APK over a
debug-signed one ("App not installed" / signatures conflict), so the phone must uninstall the debug
app once before installing the first release APK. Every later release APK updates in place.

## In-app updates

An installed version containing the updater checks its signed-in server when the app opens, returns to the foreground,
or comes back online, and periodically while it is visible. Stable (`no.pecori.sonder`) and beta
(`no.pecori.sonder.beta`) discover only their own channel. An update notice and Settings › App offer the newest strictly
higher version. The notice is also available in Listen, and the reader shows it in its foot. Tapping Update first
pauses playback and waits for the confirmed playback and pending reader positions to be saved on the device. If a
position cannot be saved, the installer does not open and the notice offers a retry. The app then downloads the single
published APK for that channel over HTTPS using the signed-in account. The app verifies its length and SHA-256,
package name, version and signing certificate against the installed
app, then opens Android's installer. Android verifies the APK and asks the user to confirm. No ADB connection is used for
this update. Settings, local progress and downloads remain in place when Android installs a compatible update.

Android 8 and later may first ask the user to allow Sonder to install unknown apps. Enable that permission, return to
Sonder and tap Update again. Cancelling the system prompt leaves the old app installed and Settings › App offers another
try. If a newer release replaces the one shown, the app checks again and asks for a fresh Update tap. If that check
fails, the notice or reader foot offers Retry check; Settings › App also offers Check even while an update is shown.
An offline server, expired login, interrupted download, corrupt APK,
wrong package or signer, equal or older version, or a server that is not HTTPS leaves the existing installation in
place; sign in or resolve the problem and retry. Updates require a single unchanged signing certificate; signing-key rotation is not supported by this updater.

**Bootstrap:** Existing installed APKs cannot run code they do not contain. After incorporating this updater into a
stable release, an existing stable user must once sign in through a browser, download the release from Settings › App or
`/api/app/android.apk`, open it and confirm Android's installer. It must have the same package and signing certificate
and a higher version code. Existing beta users likewise need one manually installed, same-signer newer beta containing
the updater. In particular, the beta 36 reference (`cd691925`) predates the updater; its beta activity uses the shared
`SonderAudio` bridge, so integrate the shared updater, its manifest permission and web changes into the beta source
before building that bootstrap. Publishing this stable branch alone does not change that separate beta checkout.
An incompatible signing identity cannot update in place: do not uninstall an existing app as an automatic recovery.

## Publishing channels

The server reads `DATA_DIR/android-updates/{stable,beta}/latest.json` and the content-addressed APK named by that
manifest. Set `SONDER_ANDROID_UPDATES_DIR` on the server and publisher to change that directory; both paths must refer to the same mounted storage. Every signed-in
account sees the same publication per channel. Metadata and APK endpoints require a real signed-in session (they are unavailable in open server mode) and
are never cached; publishing another release leaves older APK files on disk but the API no longer serves them.

Deploy the server changes that resolve the legacy APK through the stable manifest before publishing the first channel
release. For stable, `scripts/build-android-release.sh --install` builds only a fetched main commit, signs one APK, and
verifies and publishes those bytes under the shared channel lock. The manifest is the single pointer for both HTTP
downloads; the old legacy file remains a compatibility mirror. If the final mirror replacement fails, the publisher
restores the previous manifest. If interrupted between those operations, the server still serves the manifest's APK;
correct the error and run the same `--install <commit>` again to repair the mirror. It reuses the saved signed APK and
verifies its version and identity. Keep that APK; a newly signed same-version file with different bytes
will be refused. If an interrupted process left `.publish.lock`, follow the recovery below before retrying.

Build beta with the separate beta-only key and monotonically increasing beta version, using the beta source and its
own documented build workflow. After inspecting and transferring the **signed** beta APK to the publication host,
run this there with an already trusted beta APK as the baseline:

```sh
node scripts/publish-android-update.mjs beta /private/signed-beta.apk /private/trusted-beta.apk \
  /path/to/data/android-updates /path/to/android-sdk/build-tools/35.0.0
```

The first publication requires an explicitly trusted same-package, same-signer baseline; the candidate must be newer
or byte-for-byte identical to it. Later publications also compare the current published APK, reject a changed signer,
reject downgrades and same-version replacement, and refuse a stable and beta signed by the same certificate. A retry
of the exact same APK is safe. The publisher verifies the Android signature with `apksigner` and reads the package and
version with `aapt`; it never reads signing keys or accesses a device. Protect the baseline and update directory as
release inputs. A `.publish.lock` left after an interrupted process intentionally blocks publication: check that the
publisher has stopped and inspect the channel files before removing that lock. The server and the APK's signing key
remain trusted; the digest detects a damaged or mixed transfer and does not independently authenticate a compromised
server or a compromised signing key.
