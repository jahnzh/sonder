#!/usr/bin/env bash
# Full Android regression: run only in a disposable checkout on a leased build host.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
[[ ${SONDER_BETA_ISOLATED_CHECKOUT:-} == 1 && -n ${TMPDIR:-} && -f "$root/.sonder-beta-isolated-test-checkout" ]] || {
  echo 'Use a disposable leased checkout and private TMPDIR for Android isolation tests.' >&2; exit 1;
}
for name in SONDER_KEYSTORE_FILE SONDER_KEYSTORE_PASSWORD SONDER_KEY_ALIAS SONDER_KEY_PASSWORD SONDER_KEYSTORE_PROPERTIES; do
  [[ -z ${!name:-} ]] || { echo 'Clear inherited stable signing variables before testing.' >&2; exit 1; }
done
[[ -n ${ANDROID_HOME:-} && -d "$root/node_modules" && ! -e "$root/android/app/build/outputs/apk" ]] || {
  echo 'The disposable checkout, Android SDK or dependencies are not ready.' >&2; exit 1;
}
work=$(mktemp -d "$TMPDIR/sonder-stable-isolation.XXXXXXXX")
last_log=''
cleanup() {
  local rc=$?
  trap - EXIT
  if (( rc != 0 )) && [[ -n $last_log && -f $work/$last_log ]]; then
    echo 'Final isolated test log lines:' >&2
    tail -n 12 "$work/$last_log" >&2
  fi
  rm -rf -- "$work"
  exit "$rc"
}
trap cleanup EXIT
export SONDER_FIXTURE_KEY_PASSWORD=synthetic-fixture-password
keytool -genkeypair -alias fixture -keyalg RSA -keysize 2048 -validity 2 -storetype PKCS12 \
  -keystore "$work/fixture.p12" -storepass:env SONDER_FIXTURE_KEY_PASSWORD \
  -keypass:env SONDER_FIXTURE_KEY_PASSWORD -dname CN=Sonder-Fixture -noprompt > "$work/keytool.log" 2>&1
fixture_cert=$(keytool -exportcert -alias fixture -keystore "$work/fixture.p12" \
  -storepass:env SONDER_FIXTURE_KEY_PASSWORD 2>/dev/null | sha256sum | cut -d' ' -f1)
[[ $fixture_cert =~ ^[0-9a-f]{64}$ ]] || { echo 'Could not inspect the disposable fixture certificate.' >&2; exit 1; }

cd "$root"
start=$(date +%s%3N)
last_log=beta-web.log
env -u SONDER_ANDROID_BETA VITE_SONDER_ANDROID_BETA=1 npm run build > "$work/beta-web.log" 2>&1
last_log=beta-sync.log
npx cap sync android > "$work/beta-sync.log" 2>&1
[[ -f android/app/src/main/assets/public/sonder-beta-build.json ]] || { echo 'Beta sync did not install its marker.' >&2; exit 1; }
printf 'Beta web build and sync: %s ms\n' "$(( $(date +%s%3N) - start ))"
gradle=(bash ./gradlew --no-daemon --max-workers=2)
cd "$root/android"
start=$(date +%s%3N)
last_log=beta-gradle.log
env SONDER_ANDROID_BETA=1 SONDER_VERSION_CODE=4 "${gradle[@]}" :app:assembleBeta > "$work/beta-gradle.log" 2>&1
beta=app/build/outputs/apk/beta/app-beta-unsigned.apk
"$ANDROID_HOME/build-tools/35.0.0/aapt" dump badging "$beta" > "$work/beta-badging"
grep -q "^package: name='no.pecori.sonder.beta' " "$work/beta-badging"
unzip -p "$beta" assets/public/sonder-beta-build.json | python3 -c 'import json,sys; assert json.load(sys.stdin)["beta"] is True'
unzip -p "$beta" assets/capacitor.config.json | python3 -c 'import json,sys; assert json.load(sys.stdin)["android"]["loggingBehavior"] == "none"'
if "$ANDROID_HOME/build-tools/35.0.0/apksigner" verify "$beta" > /dev/null 2>&1; then echo 'Expected an unsigned beta fixture.' >&2; exit 1; fi
printf 'Unsigned beta assembly: %s ms\n' "$(( $(date +%s%3N) - start ))"

# Keep the existing focused beta guards in the same isolated checkout.
cd "$root"
last_log=beta-guards.log
SONDER_BETA_ISOLATED_CHECKOUT=1 bash tests/android-beta-variants.sh > "$work/beta-guards.log" 2>&1
echo 'Focused beta variant guards passed.'
cd "$root/android"

# Use only the disposable fixture key for actual stable package attempts.
export SONDER_KEYSTORE_FILE="$work/fixture.p12"
export SONDER_KEYSTORE_PASSWORD="$SONDER_FIXTURE_KEY_PASSWORD"
export SONDER_KEY_ALIAS=fixture
export SONDER_KEY_PASSWORD="$SONDER_FIXTURE_KEY_PASSWORD"
release=app/build/outputs/apk/release/app-release.apk
debug=app/build/outputs/apk/debug/app-debug.apk
for task in :app:assemble :app:assembleRelease :app:assembleDebug :app:packageRelease :app:bundleRelease; do
  last_log=refusal.log
  if env -u SONDER_ANDROID_BETA -u VITE_SONDER_ANDROID_BETA "${gradle[@]}" "$task" > "$work/refusal.log" 2>&1; then
    if [[ -f $release ]] && unzip -l "$release" assets/public/sonder-beta-build.json | grep -q sonder-beta-build; then
      echo 'A signed stable fixture unexpectedly packaged beta web assets.' >&2
    else
      echo 'A stable task unexpectedly accepted beta web assets.' >&2
    fi
    exit 1
  fi
  grep -Fq 'Beta web assets cannot be packaged in the stable app' "$work/refusal.log" || {
    echo 'A stable build failed for an unexpected reason.' >&2; tail -n 12 "$work/refusal.log" >&2; exit 1;
  }
  if grep -Eq '^> Task :app:(validateSigningRelease|packageRelease|packageDebug|signReleaseBundle)' "$work/refusal.log"; then
    echo 'A stable signing or packaging task ran before refusal.' >&2; exit 1
  fi
  [[ ! -e $release && ! -e $debug ]] || { echo 'Stable APK output was created before refusal.' >&2; exit 1; }
done
echo 'Aggregate, release, debug, package and bundle tasks refused beta assets before packaging.'

cd "$root"
start=$(date +%s%3N)
last_log=stable-web.log
env -u SONDER_ANDROID_BETA -u VITE_SONDER_ANDROID_BETA npm run build > "$work/stable-web.log" 2>&1
last_log=stable-sync.log
npx cap sync android > "$work/stable-sync.log" 2>&1
[[ ! -e android/app/src/main/assets/public/sonder-beta-build.json ]] || { echo 'Stable sync left the beta marker behind.' >&2; exit 1; }
printf 'Stable web build and sync: %s ms\n' "$(( $(date +%s%3N) - start ))"
cd "$root/android"
start=$(date +%s%3N)
last_log=stable-aggregate.log
env -u SONDER_ANDROID_BETA -u VITE_SONDER_ANDROID_BETA SONDER_VERSION_CODE=4 "${gradle[@]}" :app:assemble > "$work/stable-aggregate.log" 2>&1
last_log=stable-release.log
env -u SONDER_ANDROID_BETA -u VITE_SONDER_ANDROID_BETA SONDER_VERSION_CODE=4 "${gradle[@]}" :app:assembleRelease > "$work/stable-release.log" 2>&1
[[ -f $debug && -f $release ]] || { echo 'Clean stable builds did not create their expected fixture APKs.' >&2; exit 1; }
for apk in "$debug" "$release"; do
  "$ANDROID_HOME/build-tools/35.0.0/aapt" dump badging "$apk" > "$work/stable-badging"
  grep -q "^package: name='no.pecori.sonder' " "$work/stable-badging"
  python3 - "$apk" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as apk:
    names = apk.namelist()
    assert 'assets/public/sonder-beta-build.json' not in names
    assert any(b'https://sonder.pecori.no' in apk.read(n) for n in names if n.startswith('assets/public/') and n.endswith('.js'))
PY
done
release_cert=$("$ANDROID_HOME/build-tools/35.0.0/apksigner" verify --print-certs "$release" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')
[[ $release_cert == "$fixture_cert" ]] || { echo 'The stable fixture was not signed with the disposable key.' >&2; exit 1; }
printf 'Clean stable aggregate and release assembly: %s ms\n' "$(( $(date +%s%3N) - start ))"
echo 'Disposable signed stable and unsigned beta artifacts contain the correct web bundles.'
