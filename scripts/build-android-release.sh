#!/usr/bin/env bash
# Build the release-signed Android APK of a committed revision on a build host (lisa by default),
# like the debug builds, and bring it back here. See docs/ANDROID_RELEASE.md.
#
# Usage: scripts/build-android-release.sh [--install] [<commit>]     (default commit: HEAD)
#
# 1. Sends `git archive <commit>` to a fresh directory under SONDER_ANDROID_REMOTE_BASE on the host,
#    runs npm ci, npm run build and npx cap sync android there.
# 2. Copies the keystore and its keystore.properties (SONDER_ANDROID_SIGNING_DIR, default
#    ~/.config/sonder/android-release) into a mode-700 directory on the host's tmpfs /tmp, builds
#    ./gradlew assembleRelease with SONDER_KEYSTORE_PROPERTIES pointing at it, and deletes it on exit.
#    No password is passed on a command line or printed.
# 3. versionCode is the commit count of <commit> here (SONDER_VERSION_CODE), so every newer build
#    installs over an older one; versionName is package.json's version plus that count.
# 4. Verifies the signature with apksigner, copies the APK to artifacts/android/, and with --install
#    to $SONDER_APK_TARGET (default /home/jahn/audiobook_streamer/data/sonder-android.apk), which
#    Settings > App serves. The remote build directory is removed at the end.
#
# Environment: SONDER_ANDROID_HOST (default lisa), SONDER_ANDROID_REMOTE_BASE (default
# /home/jahn/sonder-ci-tmp; lisa's /tmp is a small tmpfs), SONDER_ANDROID_SIGNING_DIR, SONDER_APK_TARGET.
set -euo pipefail

INSTALL=0
COMMIT=HEAD
for arg in "$@"; do
  case "$arg" in
    --install) INSTALL=1 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    -*) echo "Usage: scripts/build-android-release.sh [--install] [<commit>]" >&2; exit 2 ;;
    *) COMMIT=$arg ;;
  esac
done

HOST=${SONDER_ANDROID_HOST:-lisa}
REMOTE_BASE=${SONDER_ANDROID_REMOTE_BASE:-/home/jahn/sonder-ci-tmp}
SIGNING_DIR=${SONDER_ANDROID_SIGNING_DIR:-$HOME/.config/sonder/android-release}
TARGET=${SONDER_APK_TARGET:-/home/jahn/audiobook_streamer/data/sonder-android.apk}
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST")

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
SHA=$(git rev-parse --verify "$COMMIT^{commit}")
VERSION_CODE=$(git rev-list --count "$SHA")
SHORT=${SHA:0:8}
log() { echo "[android-release] $*"; }

[[ -f $SIGNING_DIR/keystore.properties ]] || { echo "[android-release] no keystore.properties in $SIGNING_DIR" >&2; exit 3; }
KEYSTORE=$(sed -n 's/^storeFile=//p' "$SIGNING_DIR/keystore.properties")
[[ -f $KEYSTORE ]] || { echo "[android-release] keystore named in keystore.properties is missing" >&2; exit 3; }

WORK=$("${SSH[@]}" "mkdir -p '$REMOTE_BASE' && mktemp -d '$REMOTE_BASE/android-release-$SHORT.XXXXXX'")
SECRETS=""
cleanup() {
  local dirs="$WORK"
  [[ -n $SECRETS ]] && dirs="$dirs $SECRETS"
  "${SSH[@]}" "rm -rf $dirs" || echo "[android-release] could not remove $dirs on $HOST; remove it by hand" >&2
}
trap cleanup EXIT

log "commit $SHA, versionCode $VERSION_CODE, building on $HOST:$WORK"
git archive --format=tar "$SHA" | "${SSH[@]}" "tar -xf - -C '$WORK'"

# Keystore to the host's tmpfs, never to its disk; storeFile rewritten to that copy.
SECRETS=$("${SSH[@]}" 'umask 077 && mktemp -d /tmp/sonder-signing.XXXXXX')
tar -C "$(dirname "$KEYSTORE")" -cf - "$(basename "$KEYSTORE")" | "${SSH[@]}" "umask 077 && tar -xf - -C '$SECRETS'"
sed "s|^storeFile=.*|storeFile=$SECRETS/$(basename "$KEYSTORE")|" "$SIGNING_DIR/keystore.properties" \
  | "${SSH[@]}" "umask 077 && cat > '$SECRETS/keystore.properties'"

"${SSH[@]}" bash -s -- "$WORK" "$SECRETS" "$VERSION_CODE" <<'REMOTE'
set -euo pipefail
WORK=$1 SECRETS=$2 VERSION_CODE=$3
source ~/.profile >/dev/null 2>&1 || true
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
cd "$WORK"
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 TMPDIR="$WORK/.tmp"
mkdir -p "$TMPDIR"
npm ci --no-audit --no-fund --loglevel=error >/dev/null
npm run build >/dev/null
npx cap sync android >/dev/null
cd android
chmod +x gradlew
SONDER_KEYSTORE_PROPERTIES="$SECRETS/keystore.properties" SONDER_VERSION_CODE="$VERSION_CODE" \
  ./gradlew --no-daemon -q assembleRelease
rm -rf "$SECRETS"
APK=app/build/outputs/apk/release/app-release.apk
[[ -f $APK ]] || { echo "[android-release] no signed APK (unsigned build?)" >&2; exit 4; }
APKSIGNER=$(ls -d "$ANDROID_HOME"/build-tools/*/apksigner | sort -V | tail -1)
"$APKSIGNER" verify --print-certs "$APK" | grep -E 'Signer #1 certificate (DN|SHA-256)'
REMOTE
SECRETS=""

mkdir -p artifacts/android
OUT="artifacts/android/sonder-$VERSION_CODE-$SHORT.apk"
scp -q -o BatchMode=yes "$HOST:$WORK/android/app/build/outputs/apk/release/app-release.apk" "$OUT"
log "signed APK: $ROOT/$OUT"

if (( INSTALL )); then
  install -m 644 "$OUT" "$TARGET.tmp"
  mv -f "$TARGET.tmp" "$TARGET"
  log "installed to $TARGET"
fi
