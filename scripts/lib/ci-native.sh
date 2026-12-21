# Called after releasing the web lease. Keep the input archive and both
# receipts in the same run directory. Only stdout carries the native receipt.
run_native_stage() {
  local inputs digest run_id remote command
  inputs=$(node "$ROOT/scripts/ci-native.mjs" "$LOCAL_REPORT_DIR" prepare) || return 1
  read -r digest run_id <<<"$inputs"
  [[ $digest =~ ^[a-f0-9]{64}$ && $run_id =~ ^run-[a-zA-Z0-9-]+$ ]] || return 1
  fleet_reserve "sonder-native-${FULL_SHA:0:12}" lisa 1 2048 900 || return $?
  remote=$(cat <<'REMOTE'
set -euo pipefail
hostname=$(hostname -s)
[[ ${hostname,,} == lisa ]]
work=$(mktemp -d "$HOME/sonder-ci-tmp/sonder-ci-native-XXXXXXXX")
cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
trap 'echo "memory.peak=$(cat "$cg/memory.peak") memory.swap.peak=$(cat "$cg/memory.swap.peak")" >&2; rm -rf "$work"' EXIT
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
tar xf ../dist.tar
test -f dist/index.html
rc=0
(npm ci --no-audit --no-fund && bash scripts/check-android.sh) >&2 || rc=$?
if (( rc == 0 )); then
  python3 - >&2 <<'PYTHON' || rc=$?
from pathlib import Path
from xml.etree import ElementTree
results = Path("android/app/build/test-results/testDebugUnitTest")
suites = [ElementTree.parse(file).getroot() for file in results.glob("TEST-*.xml")]
counts = {key: sum(int(s.get(key, "0")) for s in suites) for key in ("tests", "failures", "errors", "skipped")}
print("Android JUnit", counts)
if not counts["tests"] or counts["failures"] or counts["errors"]:
    raise SystemExit(1)
PYTHON
fi
printf '{"host":"lisa","sha":"%s","distSha256":"%s","runId":"%s","startedAt":"%s","completedAt":"%s","exitCode":%d}\n' \
  "$1" "$2" "$3" "$started" "$(date -u +%FT%T.%3NZ)" "$rc"
REMOTE
)
  printf -v command '%sbash -c %q _ %q %q %q' "$(fleet_command)" "$remote" "$FULL_SHA" "$digest" "$run_id"
  FLEET_IN_USE=1
  {
    git archive --prefix=checkout/ "$FULL_SHA" -- . ':!.env*' ':!data' ':!artifacts' ':!*.pem' ':!*.key' ':!*.p12' ':!*.jks' ':!*.keystore' ':!**/keystore.properties' ':!.npmrc' &&
    tar cf - -C "$LOCAL_REPORT_DIR" dist.tar
  } | ssh "${FLEET_SSH[@]}" -o ClearAllForwardings=yes "$FLEET_HOST" "$command" \
      >"$LOCAL_REPORT_DIR/android.json" 2>"$LOCAL_REPORT_DIR/android.log" || return 4
  node "$ROOT/scripts/ci-native.mjs" "$LOCAL_REPORT_DIR" finish
}
