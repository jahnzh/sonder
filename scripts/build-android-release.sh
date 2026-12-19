#!/usr/bin/env bash
# Build a committed Android release on lisa and sign it on this machine. See docs/ANDROID_RELEASE.md.
# Usage: scripts/build-android-release.sh [--install] [<commit>]  (default: HEAD, or fetched main with --install)
set -euo pipefail

INSTALL=0
COMMIT=''
for arg in "$@"; do
  case "$arg" in
    --install) INSTALL=1 ;;
    -h|--help) sed -n '2,3p' "$0"; exit 0 ;;
    -*) echo 'Usage: scripts/build-android-release.sh [--install] [<commit>]' >&2; exit 2 ;;
    *) COMMIT=$arg ;;
  esac
done

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
[[ $(git rev-parse --is-shallow-repository) == false ]] || { echo 'A full git history is required for versionCode' >&2; exit 1; }
if (( INSTALL )); then
  # A main descendant has a greater commit count. A branch-only build could block a later main release.
  git fetch --no-tags origin main
  COMMIT=${COMMIT:-FETCH_HEAD}
else
  COMMIT=${COMMIT:-HEAD}
fi
SHA=$(git rev-parse --verify --end-of-options "$COMMIT^{commit}")
if (( INSTALL )); then
  git merge-base --is-ancestor "$SHA" FETCH_HEAD || { echo 'Only a commit already on origin/main can be installed' >&2; exit 1; }
fi
VERSION_CODE=$(git rev-list --count "$SHA")
SHORT=${SHA:0:8}
HOST=${SONDER_ANDROID_HOST:-lisa}
REMOTE_BASE=${SONDER_ANDROID_REMOTE_BASE:-/home/jahn/sonder-ci-tmp}
SIGNING_DIR=${SONDER_ANDROID_SIGNING_DIR:-$HOME/.config/sonder/android-release}
TARGET=${SONDER_APK_TARGET:-/home/jahn/audiobook_streamer/data/sonder-android.apk}
OUT_DIR=${SONDER_ANDROID_OUTPUT_DIR:-$ROOT/artifacts/android}
[[ $REMOTE_BASE =~ ^/[a-zA-Z0-9._/-]+$ && $REMOTE_BASE != / ]] || { echo 'Remote base must be a safe absolute path' >&2; exit 2; }
[[ -f $SIGNING_DIR/keystore.properties ]] || { echo "No signing properties in $SIGNING_DIR" >&2; exit 1; }
if [[ -n ${JAVA_HOME:-} ]]; then export PATH="$JAVA_HOME/bin:$PATH"; fi
command -v java >/dev/null || { echo 'Java is required on the signing host' >&2; exit 1; }
if [[ -n ${SONDER_ANDROID_BUILD_TOOLS:-} ]]; then
  BUILD_TOOLS=$SONDER_ANDROID_BUILD_TOOLS
else
  SDK=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}
  BUILD_TOOLS=$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1 || true)
fi
for tool in apksigner aapt zipalign; do
  [[ -x $BUILD_TOOLS/$tool ]] || { echo "Android build tool $tool is required on the signing host" >&2; exit 1; }
done
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST")
if (( INSTALL )); then
  [[ -f $TARGET ]] || { echo 'The current served APK is required to verify its signing identity' >&2; exit 1; }
  exec 8>"$TARGET.lock"
  flock -n 8 || { echo 'Another Android update is already running' >&2; exit 1; }
fi

mkdir -p "$OUT_DIR"
OUT_DIR=$(cd "$OUT_DIR" && pwd)
TMP=$(mktemp -d "$OUT_DIR/.android-transfer.XXXXXXXX")
STAGE=''
LEASED=0
HOLDER="sonder-android-$$"
cleanup() {
  if [[ -n $STAGE ]]; then "${SSH[@]}" "rm -rf -- '$STAGE'" || echo "Remove $HOST:$STAGE by hand" >&2; fi
  rm -rf -- "$TMP"
  if (( LEASED )); then python3 "$ROOT/scripts/android-host-lease.py" release "$HOLDER" || true; fi
}
trap cleanup EXIT

if [[ $HOST == lisa ]]; then
  python3 "$ROOT/scripts/android-host-lease.py" acquire "$HOLDER"
  LEASED=1
  # The emulator may not use the advisory lease yet. Do not contend with it.
  EMULATORS=$("${SSH[@]}" 'ps -eo args | awk '\''$1 ~ /qemu-system/ && /-avd/ { count++ } END { print count+0 }'\''')
  if (( EMULATORS > 0 )); then
    echo 'An Android emulator is running on lisa; retry after it finishes' >&2
    exit 1
  fi
fi

echo "[android-release] commit $SHA, versionCode $VERSION_CODE, build host $HOST"
STAGE=$("${SSH[@]}" "mkdir -p -- '$REMOTE_BASE' && mktemp -d '$REMOTE_BASE/android-stage.XXXXXXXX'")
start=$(date +%s%3N)
git archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p '$STAGE/source' && tar -xf - -C '$STAGE/source'"
echo "[android-release] source transfer: $(( $(date +%s%3N) - start )) ms"
"${SSH[@]}" bash -s -- "$STAGE" "$REMOTE_BASE/android-release-cache" "$VERSION_CODE" < "$ROOT/scripts/android-release-remote.sh"
start=$(date +%s%3N)
scp -q -o BatchMode=yes "$HOST:$STAGE/unsigned.apk" "$TMP/unsigned.apk"
echo "[android-release] APK transfer: $(( $(date +%s%3N) - start )) ms"
ARGS=("$TMP/unsigned.apk" "$OUT_DIR/sonder-$VERSION_CODE-$SHORT.apk" "$SIGNING_DIR/keystore.properties" "$BUILD_TOOLS" "$VERSION_CODE")
if (( INSTALL )); then ARGS+=("$TARGET"); fi
start=$(date +%s%3N)
node "$ROOT/scripts/android-sign-release.mjs" "${ARGS[@]}"
echo "[android-release] local signing and verification: $(( $(date +%s%3N) - start )) ms"
if (( INSTALL )); then echo '[android-release] Phone: open the authenticated /api/app/android.apk link and confirm the Android update.'; fi
