# Called after releasing the web lease. Keep the input archive and both
# receipts in the same run directory. Only stdout carries the native receipt.
run_native_stage() {
  local inputs digest run_id remote command
  inputs=$(node "$ROOT/scripts/ci-native.mjs" "$LOCAL_REPORT_DIR" prepare) || return 4
  read -r digest run_id <<<"$inputs"
  [[ $digest =~ ^[a-f0-9]{64}$ && $run_id =~ ^run-[a-zA-Z0-9-]+$ ]] || return 4
  native_error=admission_failed
  local reserve=fleet_reserve
  if (( ${WEB_COUNT:-0} )); then reserve=full_reserve; fi
  "$reserve" "sonder-native-${FULL_SHA:0:12}" lisa 1 2048 900 || return $?
  native_error=transfer_failed
  remote=$(cat <<'REMOTE'
set -euo pipefail
hostname=$(hostname -s)
[[ ${hostname,,} == lisa ]]
work=$(mktemp -d "$HOME/sonder-ci-tmp/sonder-ci-native-XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
mkdir tmp checkout
export TMPDIR="$work/tmp" ANDROID_HOME="$HOME/Android/Sdk"
export JAVA_TOOL_OPTIONS="-XX:ActiveProcessorCount=1"
export GRADLE_OPTS="-Dorg.gradle.jvmargs=-Xmx768m -Dorg.gradle.daemon=false"
started=$(date -u +%FT%T.%3NZ)
# Two consecutive tar streams, one Git archive and one containing dist.tar.
tar --ignore-zeros -xf -
echo "$2  dist.tar" | sha256sum -c - >&2
cd checkout
source scripts/lib/fleet.sh
if [[ -n $4 ]]; then
  echo "lease=$4 run=$3 sha=$1 dist=$2" >&2
  cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
  echo "cpu.max=$(cat "$cg/cpu.max")" >&2
fi
trap 'fleet_metrics >&2; rm -rf "$work"' EXIT
tar xf ../dist.tar
test -f dist/index.html
rc=0
phase=npm
npm ci --no-audit --no-fund >&2 || rc=$?
if (( rc == 0 )); then
  phase=android
  bash scripts/check-android.sh >&2 || rc=$?
fi
python3 - "$1" "$2" "$3" "$started" "$rc" "$phase" <<'PYTHON'
import json, sys
from datetime import datetime, timezone
from pathlib import Path
from xml.etree import ElementTree
sha, digest, run_id, started, code, phase = sys.argv[1:]
results = Path("android/app/build/test-results/testDebugUnitTest")
suites = [ElementTree.parse(file).getroot() for file in results.glob("TEST-*.xml")]
counts = {key: sum(int(s.get(key, "0")) for s in suites) for key in ("tests", "failures", "errors", "skipped")}
print("Android JUnit", counts, file=sys.stderr)
rc = int(code)
if phase == "android" and counts["tests"] > counts["skipped"]:
    if counts["failures"] or counts["errors"]:
        phase, rc = "tests", rc or 1
    elif not rc:
        phase = "tests"
elif not rc:
    rc = 1
print(json.dumps(dict(host="lisa", sha=sha, distSha256=digest, runId=run_id, startedAt=started,
    completedAt=datetime.now(timezone.utc).isoformat(timespec="milliseconds"), exitCode=rc,
    phase=phase, junit=counts)))
PYTHON
REMOTE
)
  printf -v command '%sbash -c %q _ %q %q %q %q' "$(fleet_command)" "$remote" "$FULL_SHA" "$digest" "$run_id" "${FLEET_ID:-}"
  FLEET_IN_USE=1
  local wrapper=()
  if (( ${WEB_COUNT:-0} )); then
    # Bound archive generation, both tar streams and the remote command
    # together. A stuck producer must not outlive the SSH consumer.
    wrapper=(full_timeout 85 900 bash -o pipefail -c "$(declare -f native_transfer); native_transfer \"\$@\"" _)
  else
    wrapper=(native_transfer)
  fi
  "${wrapper[@]}" "$FULL_SHA" "$LOCAL_REPORT_DIR" "${FLEET_SSH[@]}" -o ClearAllForwardings=yes "$FLEET_HOST" "$command" \
      >"$LOCAL_REPORT_DIR/android.json" 2>"$LOCAL_REPORT_DIR/android.log" || return $?
  native_error=""
}

native_transfer() {
  local sha=$1 dir=$2
  shift 2
  {
    git archive --prefix=checkout/ "$sha" -- . ':!.env*' ':!data' ':!artifacts' ':!*.pem' ':!*.key' ':!*.p12' ':!*.jks' ':!*.keystore' ':!**/keystore.properties' ':!.npmrc' &&
    tar cf - -C "$dir" dist.tar
  } | ssh "$@"
}
