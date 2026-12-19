#!/usr/bin/env bash
# Verify the explicitly selected installed beta on leased lisa, without updating it.
set -euo pipefail
umask 077
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
[[ $# == 1 && -n ${SONDER_BETA_SCRATCH:-} ]] || { echo 'Select one private beta device and an external scratch directory.' >&2; exit 2; }
SELECTION=$1
SCRATCH=$(realpath -e -- "$SONDER_BETA_SCRATCH")
[[ $(findmnt -n -o TARGET -T "$SCRATCH") == /mnt/usb_4t_1 ]] || { echo 'Beta scratch must be on the approved external volume.' >&2; exit 1; }
RUN=$(mktemp -d "$SCRATCH/sonder-beta-live-run.XXXXXXXX")
HOLDER="sonder-beta-live-${RUN##*.}"
GUARD=/home/jahn/sonder-ci-tmp/android-release-active
LEGACY=/home/jahn/sonder-ci-tmp/android-release-cache/cleanup-pending
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 lisa)
STAGE=''
PHASE=none
MARKER=''
CONFIRMED=0
LEASED=0
GUARD_HELD=0
cleanup() {
  local rc=$? safe=1
  trap - EXIT INT TERM HUP
  if [[ $PHASE == transfer ]]; then
    if (( CONFIRMED )); then
      timeout 25s "${SSH[@]}" "flock -n '$STAGE/transfer.lock' true" || safe=0
    else
      [[ $MARKER =~ ^transfer-(helpers|apk|inspect)-finished$ ]] && \
        timeout 25s "${SSH[@]}" "for n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do test -f '$STAGE/$MARKER' && flock -n '$STAGE/transfer.lock' true && exit 0; sleep 0.2; done; exit 1" || safe=0
    fi
  fi
  if [[ -n $STAGE ]] && (( safe )); then
    if ! timeout 25s "${SSH[@]}" python3 - "$STAGE" "$HOLDER" <<'PY'
import os,pathlib,re,shutil,sys
stage=pathlib.Path(sys.argv[1]); holder=sys.argv[2]
if stage.parent != pathlib.Path('/home/jahn/sonder-ci-tmp') or not re.fullmatch(r'sonder-beta-live-check\.[A-Za-z0-9]+',stage.name):
    raise SystemExit('Cannot verify beta inspection stage')
if stage.is_symlink() or (stage/'.owner').read_text().strip()!=holder:
    raise SystemExit('Cannot verify beta inspection ownership')
parents=set(); pid=os.getpid()
while pid>1:
    parents.add(pid)
    try: pid=int(pathlib.Path(f'/proc/{pid}/stat').read_text().split(') ',1)[1].split()[1])
    except (OSError,ValueError,IndexError): break
for process in pathlib.Path('/proc').iterdir():
    if not process.name.isdigit() or int(process.name) in parents: continue
    try:
        if process.stat().st_uid==os.getuid() and os.fsencode(stage) in (process/'cmdline').read_bytes():
            raise SystemExit('Beta inspection stage is still in use')
    except (FileNotFoundError,ProcessLookupError): continue
    except PermissionError: raise SystemExit('Cannot verify beta inspection isolation')
shutil.rmtree(stage)
PY
    then safe=0; fi
  fi
  if (( GUARD_HELD && safe )); then
    timeout 25s "${SSH[@]}" "test \"\$(cat '$GUARD/owner' 2>/dev/null)\" = '$HOLDER' && rm -- '$GUARD/owner' && rmdir -- '$GUARD'" || safe=0
  fi
  if (( LEASED && safe )); then
    PYTHONDONTWRITEBYTECODE=1 TMPDIR="$RUN/tmp" python3 "$REPO/scripts/android-host-lease.py" release "$HOLDER" >> "$RUN/lease.log" 2>&1 || rc=1
  elif (( LEASED )); then
    echo 'Inspection cleanup is unconfirmed; the owned lease and guard remain for inspection.' >&2
    rc=1
  fi
  if (( safe )); then rm -rf -- "$RUN"; else echo 'Private inspection scratch was retained.' >&2; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 124' INT TERM HUP
transfer() {
  local seconds=$1 command=$2 status=0
  CONFIRMED=0
  timeout "$seconds" "${SSH[@]}" "$command" || status=$?
  if (( status < 124 )); then CONFIRMED=1; fi
  return "$status"
}
mkdir "$RUN/tmp"
export TMPDIR="$RUN/tmp" TEMP="$RUN/tmp" TMP="$RUN/tmp"
git -C "$REPO" ls-files --cached -z > "$RUN/source.list"
python3 "$REPO/scripts/android-beta-source.py" "$REPO" "$RUN/source.list"
git -C "$REPO" ls-files --error-unmatch scripts/android-beta-device.mjs scripts/android-beta-live-inspect.mjs > /dev/null
node "$REPO/scripts/android-beta-live-capture.mjs" "$SELECTION" "$RUN/installed-before.apk"
(cd "$REPO" && tar --no-recursion -czf "$RUN/helpers.tgz" scripts/android-beta-device.mjs scripts/android-beta-live-inspect.mjs)
PYTHONDONTWRITEBYTECODE=1 TMPDIR="$RUN/tmp" python3 "$REPO/scripts/android-host-lease.py" acquire "$HOLDER" 'Private Sonder Beta signer inspection' > "$RUN/lease.log" 2>&1
LEASED=1
EMULATORS=$(timeout 25s "${SSH[@]}" bash -s < "$REPO/scripts/android-emulator-processes.sh")
[[ $EMULATORS == 0 ]] || { echo 'The build host is running an emulator.' >&2; exit 1; }
GUARD_HELD=1
if ! timeout 25s "${SSH[@]}" "test ! -e '$LEGACY' && mkdir -- '$GUARD' && umask 077 && printf '%s\n' '$HOLDER' > '$GUARD/owner'"; then
  GUARD_STATE=$(timeout 25s "${SSH[@]}" "if test ! -e '$GUARD'; then echo absent; elif test \"\$(cat '$GUARD/owner' 2>/dev/null)\" = '$HOLDER'; then echo ours; else echo other; fi") || GUARD_STATE=unknown
  [[ $GUARD_STATE != absent && $GUARD_STATE != other ]] || GUARD_HELD=0
  echo 'The shared Android build guard is unavailable.' >&2; exit 1
fi
STAGE="/home/jahn/sonder-ci-tmp/sonder-beta-live-check.${RUN##*.}"
[[ $STAGE =~ ^/home/jahn/sonder-ci-tmp/sonder-beta-live-check\.[A-Za-z0-9]+$ ]] || { STAGE=''; exit 1; }
timeout 25s "${SSH[@]}" "mkdir -m 700 '$STAGE' && umask 077 && printf '%s\n' '$HOLDER' > '$STAGE/.owner' && : > '$STAGE/transfer.lock'"
PHASE=transfer
for item in helpers apk; do
  if [[ $item == helpers ]]; then LOCAL="$RUN/helpers.tgz"; REMOTE="$STAGE/helpers.tgz"; else LOCAL="$RUN/installed-before.apk"; REMOTE="$STAGE/installed.apk"; fi
  HASH=$(sha256sum "$LOCAL" | cut -d' ' -f1)
  MARKER="transfer-$item-finished"
  transfer 120s "umask 077; flock -x '$STAGE/transfer.lock' bash -c 'trap \"touch $STAGE/$MARKER\" EXIT; set -e; cat > $REMOTE; echo \"$HASH  $REMOTE\" | sha256sum -c --status'" < "$LOCAL"
done
MARKER=transfer-inspect-finished
transfer 120s "umask 077; flock -x '$STAGE/transfer.lock' bash -c 'trap \"touch $STAGE/$MARKER\" EXIT; set -e; tar -xzf $STAGE/helpers.tgz -C $STAGE; source ~/.profile >/dev/null 2>&1 || true; export ANDROID_HOME=\${ANDROID_HOME:-\$HOME/Android/Sdk}; node $STAGE/scripts/android-beta-live-inspect.mjs $STAGE/installed.apk'" > "$RUN/inspect.log" 2>&1
node "$REPO/scripts/android-beta-live-capture.mjs" "$SELECTION" "$RUN/installed-after.apk"
cmp -s -- "$RUN/installed-before.apk" "$RUN/installed-after.apk" || { echo 'The installed beta changed during verification.' >&2; exit 1; }
echo 'The selected installed beta package and signer were verified.'
