#!/usr/bin/env bash
# Run on the Android build host. The caller supplies a freshly unpacked git archive.
set -euo pipefail

STAGE=$1
CACHE=$2
VERSION_CODE=$3
source ~/.profile >/dev/null 2>&1 || true
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
# A private daemon registry lets failure cleanup stop only this build's daemon.
export GRADLE_USER_HOME="$CACHE/gradle-home"
# A live writable dependency cache is not a safe Gradle read-only cache.
unset GRADLE_RO_DEP_CACHE
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
# This host builds only unsigned APKs. In particular, never fall back to a host key.
unset SONDER_KEYSTORE_FILE SONDER_KEYSTORE_PASSWORD SONDER_KEY_ALIAS SONDER_KEY_PASSWORD SONDER_KEYSTORE_PROPERTIES

mkdir -p "$CACHE"
exec 9>"$CACHE/.lock"
flock -x 9
WORK="$CACHE/checkout"
mkdir -p "$WORK"
GRADLE_STARTED=0
cleanup() {
  local rc=$?
  local clean=1
  trap - EXIT INT TERM HUP
  if (( rc != 0 && GRADLE_STARTED )); then
    touch "$CACHE/cleanup-pending"
    if (cd "$WORK/android" && timeout --kill-after=5s 40s bash ./gradlew --stop 9>&-); then
      rm "$CACHE/cleanup-pending"
    else
      echo 'Could not confirm that the isolated Gradle daemon stopped; inspect cleanup-pending' >&2
      clean=0
    fi
  fi
  (( clean )) && touch "$STAGE/finished"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 124' INT TERM HUP
[[ ! -e $CACHE/cleanup-pending ]] || { echo 'Previous Android build cleanup needs inspection' >&2; exit 1; }
# Refuse before rsync can delete or overwrite an unexpected key or signing configuration.
for dir in "$WORK" "$STAGE/source"; do
  unexpected=$(find "$dir" \( -iname 'keystore.properties' -o -iname '*.jks' -o -iname '*.keystore' -o -iname '*.p12' -o -iname '*.pfx' \) -print -quit)
  [[ -z $unexpected ]] || { echo "Unexpected signing file in Android build directory: $unexpected" >&2; exit 1; }
done
start=$(date +%s%3N)
# Do not copy archive timestamps: even unchanged files get the new commit's timestamp.
rsync -rlp --checksum --delete \
  --exclude='/node_modules/' --exclude='/dist/' \
  --exclude='/android/.gradle/' --exclude='/android/build/' --exclude='/android/**/build/' \
  --exclude='/android/capacitor-cordova-android-plugins/' \
  --exclude='/android/app/src/main/assets/public/' \
  --exclude='/android/app/src/main/assets/capacitor.config.json' \
  --exclude='/android/app/src/main/assets/capacitor.plugins.json' \
  --exclude='/android/app/src/main/res/xml/config.xml' \
  --exclude='[Kk][Ee][Yy][Ss][Tt][Oo][Rr][Ee].[Pp][Rr][Oo][Pp][Ee][Rr][Tt][Ii][Ee][Ss]' \
  --exclude='*.[Jj][Kk][Ss]' --exclude='*.[Kk][Ee][Yy][Ss][Tt][Oo][Rr][Ee]' \
  --exclude='*.[Pp]12' --exclude='*.[Pp][Ff][Xx]' \
  "$STAGE/source/" "$WORK/"
cd "$WORK"
[[ ! -e android/keystore.properties && ! -L android/keystore.properties ]] || { echo 'Unexpected Android signing properties in build cache' >&2; exit 1; }
printf '[android-release] source sync: %s ms\n' "$(( $(date +%s%3N) - start ))"

# npm ci is required for a changed lockfile or runtime, but need not run for each edit.
install_key=$({ sha256sum package.json package-lock.json; [[ ! -f .npmrc ]] || sha256sum .npmrc; node --version; npm --version; uname -sm; } | sha256sum | cut -d' ' -f1)
if [[ ! -d node_modules || ! -f "$CACHE/npm-key" || $(cat "$CACHE/npm-key") != "$install_key" ]]; then
  start=$(date +%s%3N)
  rm -f "$CACHE/npm-key"
  npm ci --no-audit --no-fund --loglevel=error 9>&-
  printf '%s\n' "$install_key" > "$CACHE/npm-key"
  printf '[android-release] npm ci: %s ms\n' "$(( $(date +%s%3N) - start ))"
else
  echo '[android-release] npm dependencies unchanged'
fi

start=$(date +%s%3N)
npm run build 9>&-
printf '[android-release] web build: %s ms\n' "$(( $(date +%s%3N) - start ))"
start=$(date +%s%3N)
npx cap sync android 9>&-
printf '[android-release] Capacitor sync: %s ms\n' "$(( $(date +%s%3N) - start ))"
start=$(date +%s%3N)
cd android
GRADLE_STARTED=1
SONDER_VERSION_CODE="$VERSION_CODE" nice -n 10 bash ./gradlew --daemon --max-workers=2 assembleRelease 9>&-
printf '[android-release] Gradle: %s ms\n' "$(( $(date +%s%3N) - start ))"
APK=app/build/outputs/apk/release/app-release-unsigned.apk
[[ -f $APK ]] || { echo 'Expected an unsigned release APK' >&2; exit 1; }
cp "$APK" "$STAGE/unsigned.apk"
