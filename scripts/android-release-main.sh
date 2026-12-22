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
# Inspect names, not key contents, and reject before any source is sent to a build host.
# This intentionally also refuses tracked files marked export-ignore.
git ls-tree -r -z --name-only "$SHA" | python3 -c '
import os, sys
for path in sys.stdin.buffer.read().split(b"\0"):
    name = path.rsplit(b"/", 1)[-1].lower()
    if name in (b"keystore.properties", b"signing.properties", b"key.properties") or name.endswith(
        (b".p12", b".pfx", b".jks", b".keystore", b".pk8", b".pem", b".key", b".der")
    ):
        print("Refusing tracked signing file: " + os.fsdecode(path), file=sys.stderr)
        raise SystemExit(1)
'
VERSION_CODE=$(git rev-list --count "$SHA")
SHORT=${SHA:0:8}
HOST=${SONDER_ANDROID_HOST:-lisa}
REMOTE_BASE=${SONDER_ANDROID_REMOTE_BASE:-/home/jahn/sonder-ci-tmp}
CACHE="$REMOTE_BASE/android-release-cache"
# This path is shared by every lisa checkout, even when REMOTE_BASE is overridden.
LISA_GUARD=/home/jahn/sonder-ci-tmp/android-release-active
LISA_LEGACY_PENDING=/home/jahn/sonder-ci-tmp/android-release-cache/cleanup-pending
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
SIGNED_APK="$OUT_DIR/sonder-$VERSION_CODE-$SHORT.apk"
UPDATES_DIR=${SONDER_ANDROID_UPDATES_DIR:-$(dirname "$TARGET")/android-updates}
publish_signed() {
  node "$ROOT/scripts/publish-android-update.mjs" stable "$SIGNED_APK" "$TARGET" "$UPDATES_DIR" "$BUILD_TOOLS" "$TARGET" "$VERSION_CODE"
  echo '[android-release] The signed APK is available through the authenticated stable update channel.'
}
# A failed mirror or a lost response can be retried without rebuilding or re-signing the same commit.
if (( INSTALL )) && [[ -f $SIGNED_APK ]]; then
  publish_signed
  exit 0
fi
TMP=$(mktemp -d "$OUT_DIR/.android-transfer.XXXXXXXX")
STAGE=''
LEASED=0
GUARD_HELD=0
REMOTE_PHASE=none
HOLDER="sonder-android-$$-${TMP##*.}"
cleanup() {
  local safe=1
  if [[ $REMOTE_PHASE != none ]]; then
    # A lost SSH connection does not prove the remote process and its daemon stopped.
    local check
    case "$REMOTE_PHASE" in
      transfer) check="test -f '$STAGE/transfer-finished'" ;;
      build) check="test -f '$STAGE/finished' && test ! -e '$CACHE/cleanup-pending' && flock -n '$CACHE/.lock' true" ;;
      download) check="test -f '$STAGE/download-finished'" ;;
    esac
    if ! timeout 25s "${SSH[@]}" "$check"; then
      safe=0
      echo "[android-release] Remote cleanup is unconfirmed; inspect $HOST:$STAGE and $CACHE before reusing lisa" >&2
    fi
  fi
  if [[ -n $STAGE ]] && (( safe )); then
    timeout 25s "${SSH[@]}" "rm -rf -- '$STAGE'" || echo "Remove $HOST:$STAGE by hand" >&2
  fi
  if (( GUARD_HELD && safe )); then
    if ! timeout 25s "${SSH[@]}" "test \"\$(cat '$LISA_GUARD/owner' 2>/dev/null)\" = '$HOLDER' && rm -- '$LISA_GUARD/owner' && rmdir -- '$LISA_GUARD'"; then
      safe=0
      echo "[android-release] Could not release the owned guard at $HOST:$LISA_GUARD" >&2
    fi
  fi
  rm -rf -- "$TMP"
  if (( LEASED && safe )); then
    python3 "$ROOT/scripts/android-host-lease.py" release "$HOLDER" || true
  elif (( LEASED )); then
    echo '[android-release] The lisa lease remains held until expiry because cleanup was not confirmed' >&2
  fi
}
trap cleanup EXIT
trap 'exit 124' INT TERM HUP

# Resolve the host itself: SSH aliases and user@host spellings must not bypass coordination.
HOST_ID=$(timeout 25s "${SSH[@]}" 'hostname -s')
[[ $HOST_ID =~ ^[A-Za-z0-9][A-Za-z0-9-]*$ ]] || { echo 'Could not determine the Android build host identity' >&2; exit 1; }
if [[ ${HOST_ID,,} == lisa ]]; then
  python3 "$ROOT/scripts/android-host-lease.py" acquire "$HOLDER"
  LEASED=1
  EMULATORS=$(timeout 25s "${SSH[@]}" bash -s < "$ROOT/scripts/android-emulator-processes.sh")
  [[ $EMULATORS =~ ^[0-9]+$ ]] || { echo 'Could not determine lisa emulator status' >&2; exit 1; }
  if (( EMULATORS > 0 )); then
    echo 'An Android emulator is running on lisa; retry after it finishes' >&2
    exit 1
  fi
  # The lease expires, so leave a persistent guard before any transfer or build.
  # A lost SSH session or process death leaves it in place for the next caller.
  if ! timeout 25s "${SSH[@]}" "
    root='/home/jahn/sonder-ci-tmp'
    cache=\"\$root/android-release-cache\"
    mkdir -p -- \"\$root\" || exit 1
    if test -e \"\$cache\" || test -L \"\$cache\"; then
      test -d \"\$cache\" && test -x \"\$cache\" || exit 1
    fi
    test ! -e '$LISA_LEGACY_PENDING' && test ! -L '$LISA_LEGACY_PENDING' || exit 1
    mkdir -- '$LISA_GUARD' && printf '%s\\n' '$HOLDER' > '$LISA_GUARD/owner'
  "; then
    echo "[android-release] Cannot acquire the lisa build guard; inspect $LISA_GUARD and $LISA_LEGACY_PENDING" >&2
    exit 1
  fi
  GUARD_HELD=1
fi

echo "[android-release] commit $SHA, versionCode $VERSION_CODE, build host $HOST"
STAGE=$("${SSH[@]}" "mkdir -p -- '$REMOTE_BASE' && mktemp -d '$REMOTE_BASE/android-stage.XXXXXXXX'")
[[ $STAGE == "$REMOTE_BASE"/android-stage.* && $STAGE =~ ^/[a-zA-Z0-9._/-]+$ ]] || { STAGE=''; echo 'Unexpected remote staging path' >&2; exit 1; }
# Linux reports uptime in centiseconds, independent of wall-clock corrections.
uptime_ms() {
  local up
  read -r up _ </proc/uptime
  echo $(( 10#${up/./} * 10 ))
}

start=$(uptime_ms)
REMOTE_SECONDS=$((5400 - SECONDS - 120))
(( REMOTE_SECONDS > 0 )) || { echo 'No time remains to transfer Android source' >&2; exit 1; }
REMOTE_PHASE=transfer
git archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p '$STAGE/source' && timeout --signal=TERM --kill-after=30s ${REMOTE_SECONDS}s tar -xf - -C '$STAGE/source'; rc=\$?; touch '$STAGE/transfer-finished'; exit \$rc"
REMOTE_PHASE=none
echo "[android-release] source transfer: $(( $(uptime_ms) - start )) ms"
# Reserve two minutes for the remote daemon cleanup before the outer 90-minute cap.
REMOTE_SECONDS=$((5400 - SECONDS - 120))
(( REMOTE_SECONDS > 0 )) || { echo 'No time remains for the Android build' >&2; exit 1; }
REMOTE_PHASE=build
"${SSH[@]}" "timeout --signal=TERM --kill-after=60s ${REMOTE_SECONDS}s bash -s -- '$STAGE' '$CACHE' '$VERSION_CODE'" < "$ROOT/scripts/android-release-remote.sh"
REMOTE_PHASE=none
start=$(uptime_ms)
REMOTE_SECONDS=$((5400 - SECONDS - 120))
(( REMOTE_SECONDS > 0 )) || { echo 'No time remains to transfer the Android APK' >&2; exit 1; }
REMOTE_PHASE=download
"${SSH[@]}" "timeout --signal=TERM --kill-after=30s ${REMOTE_SECONDS}s cat '$STAGE/unsigned.apk'; rc=\$?; touch '$STAGE/download-finished'; exit \$rc" > "$TMP/unsigned.apk"
REMOTE_PHASE=none
EXPECTED=$(timeout 45s "${SSH[@]}" "timeout --signal=TERM --kill-after=5s 20s sha256sum '$STAGE/unsigned.apk'" | cut -d' ' -f1)
ACTUAL=$(sha256sum "$TMP/unsigned.apk" | cut -d' ' -f1)
[[ $EXPECTED =~ ^[0-9a-f]{64}$ && $ACTUAL == "$EXPECTED" ]] || { echo 'Transferred Android APK did not match the remote file' >&2; exit 1; }
echo "[android-release] APK transfer: $(( $(uptime_ms) - start )) ms"
ARGS=("$TMP/unsigned.apk" "$SIGNED_APK" "$SIGNING_DIR/keystore.properties" "$BUILD_TOOLS" "$VERSION_CODE")
start=$(uptime_ms)
node "$ROOT/scripts/android-sign-release.mjs" "${ARGS[@]}"
echo "[android-release] local signing and verification: $(( $(uptime_ms) - start )) ms"
if (( INSTALL )); then
  # Publication and verification of the legacy mirror and stable channel share the channel lock.
  publish_signed
fi
