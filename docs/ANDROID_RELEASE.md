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
versionCode than the APK already served. A branch-only update could have a higher commit count than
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
