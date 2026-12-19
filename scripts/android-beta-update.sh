#!/usr/bin/env bash
# Build on leased lisa; update an explicitly selected beta only when requested.
set -euo pipefail
umask 077
BETA_REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
BETA_MODE=${1:-}
case "$BETA_MODE" in
  --build-only) [[ $# -ge 2 ]] || exit 2; BETA_SELECTION=''; BETA_OUTPUT=$2; shift 2 ;;
  --update) [[ $# -ge 3 ]] || exit 2; BETA_SELECTION=$2; BETA_OUTPUT=$3; shift 3 ;;
  *) echo 'Choose --build-only OUTPUT_APK or --update PRIVATE_SELECTION OUTPUT_APK [--initialize|--adopt-history BASELINE_APK]' >&2; exit 2 ;;
esac
BETA_BASELINE=''
BETA_HISTORY_ACTION=''
if [[ $# != 0 ]]; then
  [[ $# == 2 && ( $1 == --initialize || $1 == --adopt-history ) && -n $2 ]] || { echo 'Use --initialize or --adopt-history with one verified baseline APK' >&2; exit 2; }
  BETA_HISTORY_ACTION=$1
  BETA_BASELINE=$2
fi
[[ -n ${SONDER_BETA_SCRATCH:-} ]] || { echo 'Set SONDER_BETA_SCRATCH to a private directory on the approved external volume' >&2; exit 2; }
BETA_SCRATCH=$(realpath -e -- "$SONDER_BETA_SCRATCH")
BETA_OUTPUT_DIR=$(realpath -e -- "$(dirname -- "$BETA_OUTPUT")")
BETA_OUTPUT_NAME=$(basename -- "$BETA_OUTPUT")
[[ $(findmnt -n -o TARGET -T "$BETA_SCRATCH") == /mnt/usb_4t_1 && $(findmnt -n -o TARGET -T "$BETA_OUTPUT_DIR") == /mnt/usb_4t_1 ]] || { echo 'Beta scratch and APK output must be on the approved external volume' >&2; exit 1; }
[[ $BETA_OUTPUT_NAME == *.apk && $BETA_OUTPUT_NAME != .apk && ! -e "$BETA_OUTPUT_DIR/$BETA_OUTPUT_NAME" && ! -L "$BETA_OUTPUT_DIR/$BETA_OUTPUT_NAME" ]] || { echo 'Choose a new APK output path' >&2; exit 1; }
BETA_OUTPUT="$BETA_OUTPUT_DIR/$BETA_OUTPUT_NAME"
if [[ -n $BETA_BASELINE ]]; then
  BETA_BASELINE=$(realpath -e -- "$BETA_BASELINE")
  [[ $(findmnt -n -o TARGET -T "$BETA_BASELINE") == /mnt/usb_4t_1 && -f $BETA_BASELINE && $(stat -c '%u:%a:%h' "$BETA_BASELINE") == "$EUID:600:1" ]] || { echo 'The baseline beta APK must be a private file on the approved external volume' >&2; exit 1; }
fi
BETA_CACHE_ID=${SONDER_BETA_CACHE_ID:-a5f4456bcd26}
[[ $BETA_CACHE_ID =~ ^[a-z0-9]{8,40}$ ]] || { echo 'Invalid private beta cache identifier' >&2; exit 1; }
BETA_RUN=$(mktemp -d "$BETA_SCRATCH/sonder-beta-run.XXXXXXXX")
BETA_HOLDER="sonder-beta-updater-${BETA_RUN##*.}"
BETA_GUARD=/home/jahn/sonder-ci-tmp/android-release-active
BETA_LEGACY=/home/jahn/sonder-ci-tmp/android-release-cache/cleanup-pending
BETA_CACHE="/home/jahn/sonder-ci-tmp/sonder-beta-cache-$BETA_CACHE_ID"
BETA_SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 lisa)
BETA_STAGE=''
BETA_PARTIAL=''
BETA_PHASE=none
BETA_TRANSFER_MARKER=''
BETA_TRANSFER_CONFIRMED=0
BETA_LEASED=0
BETA_GUARD_HELD=0
cleanup() {
  local rc=$? safe=1
  trap - EXIT INT TERM HUP
  if [[ $BETA_PHASE == device ]]; then
    BETA_DEVICE_PHASE=$(cat "$BETA_RUN/device-phase" 2>/dev/null) || BETA_DEVICE_PHASE=unknown
    case "$BETA_DEVICE_PHASE" in
      local) BETA_TRANSFER_CONFIRMED=1 ;;
      'pending transfer-candidate-finished'|'pending transfer-installed-finished'|'pending transfer-inspection-finished')
        BETA_TRANSFER_MARKER=${BETA_DEVICE_PHASE#pending }; BETA_TRANSFER_CONFIRMED=0 ;;
      *) safe=0 ;;
    esac
  fi
  if (( safe )) && [[ $BETA_PHASE == transfer || $BETA_PHASE == device ]]; then
    if (( BETA_TRANSFER_CONFIRMED )); then
      timeout 25s "${BETA_SSH[@]}" "flock -n '$BETA_STAGE/transfer.lock' true" || safe=0
    else
      [[ $BETA_TRANSFER_MARKER =~ ^transfer-(source|baseline|extract|output|candidate|installed|inspection)-finished$ ]] && \
        timeout 25s "${BETA_SSH[@]}" "for n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do test -f '$BETA_STAGE/$BETA_TRANSFER_MARKER' && flock -n '$BETA_STAGE/transfer.lock' true && exit 0; sleep 0.2; done; exit 1" || safe=0
    fi
  elif [[ $BETA_PHASE == build ]]; then
    timeout 25s "${BETA_SSH[@]}" "test -f '$BETA_STAGE/finished' && test ! -e '$BETA_CACHE/cleanup-pending' && flock -n '$BETA_CACHE/.lock' true" || safe=0
  fi
  if [[ -n $BETA_STAGE ]] && (( safe )); then
    if ! timeout 25s "${BETA_SSH[@]}" python3 - "$BETA_STAGE" "$BETA_HOLDER" <<'PY'
import os, pathlib, shutil, sys
stage = pathlib.Path(sys.argv[1])
if stage.parent != pathlib.Path('/home/jahn/sonder-ci-tmp') or not stage.name.startswith('sonder-beta-stage.'):
    raise SystemExit('Cannot verify beta staging directory')
if (stage / '.owner').read_text().strip() != sys.argv[2]:
    raise SystemExit('Cannot verify beta staging ownership')
parents = set()
pid = os.getpid()
while pid > 1:
    parents.add(pid)
    try:
        pid = int(pathlib.Path(f'/proc/{pid}/stat').read_text().split(') ', 1)[1].split()[1])
    except (OSError, ValueError, IndexError):
        break
for process in pathlib.Path('/proc').iterdir():
    if not process.name.isdigit() or int(process.name) in parents:
        continue
    try:
        if process.stat().st_uid != os.getuid():
            continue
        command = (process / 'cmdline').read_bytes().replace(b'\0', b' ')
        # Transfers inherit the stage lock, and the build runs in a verified
        # empty scope. Other same-user processes may deny cwd/fd inspection.
        if os.fsencode(stage) in command:
            raise SystemExit('Beta staging directory is still in use')
    except (FileNotFoundError, ProcessLookupError):
        continue
    except PermissionError:
        raise SystemExit('Cannot verify beta staging process isolation')
shutil.rmtree(stage)
PY
    then safe=0; fi
  fi
  if (( BETA_GUARD_HELD && safe )); then
    timeout 25s "${BETA_SSH[@]}" "test \"\$(cat '$BETA_GUARD/owner' 2>/dev/null)\" = '$BETA_HOLDER' && rm -- '$BETA_GUARD/owner' && rmdir -- '$BETA_GUARD'" || safe=0
  fi
  if (( BETA_LEASED && safe )); then
    PYTHONDONTWRITEBYTECODE=1 TMPDIR="$BETA_RUN/tmp" python3 "$BETA_REPO/scripts/android-host-lease.py" release "$BETA_HOLDER" >> "$BETA_RUN/lease.log" 2>&1 || rc=1
  elif (( BETA_LEASED )); then
    echo 'Remote cleanup is unconfirmed; the owned lease and guard remain for inspection.' >&2
    rc=1
  fi
  if [[ -n $BETA_PARTIAL ]]; then rm -f -- "$BETA_PARTIAL" || rc=1; fi
  if (( safe )); then rm -rf -- "$BETA_RUN"; else echo 'Private build logs remain in the scratch directory.' >&2; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 124' INT TERM HUP
transfer() {
  local seconds=$1 command=$2 status=0
  BETA_TRANSFER_CONFIRMED=0
  timeout "$seconds" "${BETA_SSH[@]}" "$command" || status=$?
  # OpenSSH returns 255 for transport errors. Timeout and signal statuses are
  # ambiguous; an ordinary remote exit status confirms the command finished.
  if (( status < 124 )); then BETA_TRANSFER_CONFIRMED=1; fi
  return "$status"
}
mkdir "$BETA_RUN/tmp"
export TMPDIR="$BETA_RUN/tmp" TEMP="$BETA_RUN/tmp" TMP="$BETA_RUN/tmp"
# Validate the exact NUL-delimited index list used by tar before creating an
# archive, accessing a device, acquiring a lease, or contacting the host.
git -C "$BETA_REPO" ls-files --cached -z > "$BETA_RUN/source.list"
python3 "$BETA_REPO/scripts/android-beta-source.py" "$BETA_REPO" "$BETA_RUN/source.list"
if [[ $BETA_MODE == --update ]]; then
  node "$BETA_REPO/scripts/android-beta-device.mjs" verify "$BETA_SELECTION"
fi
(cd "$BETA_REPO" && tar --no-recursion --null -T "$BETA_RUN/source.list" -czf "$BETA_RUN/source.tgz")
echo 'Acquiring the private Android build-host lease'
PYTHONDONTWRITEBYTECODE=1 TMPDIR="$BETA_RUN/tmp" python3 "$BETA_REPO/scripts/android-host-lease.py" acquire "$BETA_HOLDER" 'Private Sonder Beta update' > "$BETA_RUN/lease.log" 2>&1
BETA_LEASED=1
BETA_EMULATORS=$(timeout 25s "${BETA_SSH[@]}" bash -s < "$BETA_REPO/scripts/android-emulator-processes.sh")
[[ $BETA_EMULATORS == 0 ]] || { echo 'The build host is running an emulator' >&2; exit 1; }
BETA_GUARD_HELD=1
if ! timeout 25s "${BETA_SSH[@]}" "test ! -e '$BETA_LEGACY' && mkdir -- '$BETA_GUARD' && umask 077 && printf '%s\n' '$BETA_HOLDER' > '$BETA_GUARD/owner'"; then
  # A failed or interrupted SSH call can still have created our guard. Release
  # the lease only when a second probe proves the guard belongs to someone else
  # or was never created; otherwise cleanup verifies our exact owner marker.
  BETA_GUARD_STATE=$(timeout 25s "${BETA_SSH[@]}" "if test ! -e '$BETA_GUARD'; then echo absent; elif test \"\$(cat '$BETA_GUARD/owner' 2>/dev/null)\" = '$BETA_HOLDER'; then echo ours; else echo other; fi") || BETA_GUARD_STATE=unknown
  [[ $BETA_GUARD_STATE != absent && $BETA_GUARD_STATE != other ]] || BETA_GUARD_HELD=0
  if [[ $BETA_GUARD_STATE == unknown ]]; then BETA_GUARD_HELD=1; fi
  echo 'The shared Android build guard is unavailable' >&2; exit 1
fi
BETA_STAGE="/home/jahn/sonder-ci-tmp/sonder-beta-stage.${BETA_RUN##*.}"
[[ $BETA_STAGE =~ ^/home/jahn/sonder-ci-tmp/sonder-beta-stage\.[A-Za-z0-9]+$ ]] || { BETA_STAGE=''; echo 'Invalid remote staging path' >&2; exit 1; }
timeout 25s "${BETA_SSH[@]}" "mkdir -m 700 '$BETA_STAGE' && umask 077 && printf '%s\n' '$BETA_HOLDER' > '$BETA_STAGE/.owner' && : > '$BETA_STAGE/transfer.lock'"
BETA_SOURCE_HASH=$(sha256sum "$BETA_RUN/source.tgz" | cut -d' ' -f1)
BETA_TRANSFER_MARKER=transfer-source-finished
BETA_PHASE=transfer
transfer 120s "umask 077; flock -x '$BETA_STAGE/transfer.lock' bash -c 'trap \"touch $BETA_STAGE/$BETA_TRANSFER_MARKER\" EXIT; set -e; cat > $BETA_STAGE/source.tgz; echo \"$BETA_SOURCE_HASH  $BETA_STAGE/source.tgz\" | sha256sum -c --status'" < "$BETA_RUN/source.tgz"
BETA_REMOTE_BASELINE=''
if [[ -n $BETA_BASELINE ]]; then
  BETA_BASELINE_HASH=$(sha256sum "$BETA_BASELINE" | cut -d' ' -f1)
  BETA_TRANSFER_MARKER=transfer-baseline-finished
  transfer 120s "umask 077; flock -x '$BETA_STAGE/transfer.lock' bash -c 'trap \"touch $BETA_STAGE/$BETA_TRANSFER_MARKER\" EXIT; set -e; cat > $BETA_STAGE/baseline.apk; chmod 600 $BETA_STAGE/baseline.apk; echo \"$BETA_BASELINE_HASH  $BETA_STAGE/baseline.apk\" | sha256sum -c --status'" < "$BETA_BASELINE"
  BETA_REMOTE_BASELINE="$BETA_STAGE/baseline.apk"
fi
BETA_TRANSFER_MARKER=transfer-extract-finished
transfer 60s "umask 077; flock -x '$BETA_STAGE/transfer.lock' bash -c 'trap \"touch $BETA_STAGE/$BETA_TRANSFER_MARKER\" EXIT; set -e; mkdir $BETA_STAGE/source; tar -xzf $BETA_STAGE/source.tgz -C $BETA_STAGE/source'"
BETA_PHASE=build
BETA_STARTED=$(date +%s%3N)
if ! "${BETA_SSH[@]}" "timeout --signal=TERM --kill-after=60s 50m bash '$BETA_STAGE/source/scripts/android-beta-build-remote.sh' '$BETA_STAGE' '$BETA_CACHE' '$BETA_REMOTE_BASELINE' '$BETA_HISTORY_ACTION'" > "$BETA_RUN/build.log" 2>&1; then
  echo 'The private beta build failed; final log lines follow:' >&2
  tail -n 25 "$BETA_RUN/build.log" >&2
  exit 1
fi
BETA_PHASE=transfer
BETA_TRANSFER_MARKER=transfer-output-finished
transfer 120s "umask 077; flock -x '$BETA_STAGE/transfer.lock' bash -c 'trap \"touch $BETA_STAGE/$BETA_TRANSFER_MARKER\" EXIT; set -e; cat $BETA_STAGE/signed.apk'" > "$BETA_RUN/candidate.apk"
BETA_PHASE=inspect
chmod 600 "$BETA_RUN/candidate.apk"
BETA_PARTIAL=$(mktemp "$BETA_OUTPUT_DIR/.sonder-beta-apk.XXXXXXXX")
cat "$BETA_RUN/candidate.apk" > "$BETA_PARTIAL"
if ! ln -- "$BETA_PARTIAL" "$BETA_OUTPUT"; then rm -- "$BETA_PARTIAL"; echo 'Could not create the APK output' >&2; exit 1; fi
rm -- "$BETA_PARTIAL"
BETA_PARTIAL=''
printf 'Beta build and transfer: %s ms\n' "$(( $(date +%s%3N) - BETA_STARTED ))"
if [[ $BETA_MODE == --update ]]; then
  BETA_STARTED=$(date +%s%3N)
  # A parent default ACL can override umask for shell redirection. Restrict the
  # creation mode itself so the phase file is never group- or world-readable.
  python3 - "$BETA_RUN/device-phase" <<'PY'
import os, sys
fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
try:
    if os.write(fd, b'local\n') != 6:
        raise OSError('Could not initialize private device phase')
    os.fsync(fd)
finally:
    os.close(fd)
PY
  BETA_PHASE=device
  BETA_TRANSFER_CONFIRMED=0
  node "$BETA_REPO/scripts/android-beta-device.mjs" update "$BETA_SELECTION" "$BETA_OUTPUT" "$BETA_RUN/installed.apk" "$BETA_STAGE" "$BETA_RUN/device-phase"
  printf 'Selected beta update: %s ms\n' "$(( $(date +%s%3N) - BETA_STARTED ))"
fi
