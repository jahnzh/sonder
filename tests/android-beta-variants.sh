#!/usr/bin/env bash
# Run only in an isolated, leased Android build checkout after the beta web sync.
set -euo pipefail
[[ ${SONDER_BETA_ISOLATED_CHECKOUT:-} == 1 && -n ${TMPDIR:-} ]] || {
  echo 'Use an isolated leased checkout and private TMPDIR for beta variant checks.' >&2; exit 1;
}
for name in SONDER_KEYSTORE_FILE SONDER_KEYSTORE_PASSWORD SONDER_KEY_ALIAS SONDER_KEY_PASSWORD SONDER_KEYSTORE_PROPERTIES; do
  [[ -z ${!name:-} ]] || { echo 'Clear inherited stable signing variables before testing.' >&2; exit 1; }
done
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root/android"
assets=app/src/main/assets/public
marker="$assets/sonder-beta-build.json"
index="$assets/index.html"
[[ -f $marker && -f $index ]] || { echo 'Build and sync the beta web bundle first.' >&2; exit 1; }
scratch=$(mktemp -d "$TMPDIR/sonder-beta-variants.XXXXXXXX")
cp "$marker" "$scratch/marker"
cp "$index" "$scratch/index"
cleanup() {
  cp "$scratch/marker" "$marker"
  cp "$scratch/index" "$index"
  rm -f "$assets/sonder-beta-unexpected-test-file"
  rm -rf -- "$scratch"
}
trap cleanup EXIT
gradle=(bash ./gradlew --no-daemon --offline --max-workers=2)
expected_failure() {
  local message=$1
  shift
  if "$@" >"$scratch/log" 2>&1; then echo 'A forbidden beta build unexpectedly succeeded.' >&2; exit 1; fi
  if ! grep -Fq "$message" "$scratch/log"; then echo 'A beta guard failed for an unexpected reason.' >&2; tail -n 15 "$scratch/log" >&2; exit 1; fi
}
rm "$marker"
expected_failure 'Build and sync the beta web bundle' env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:preBetaBuild
cp "$scratch/marker" "$marker"
python3 -c 'import json,sys; p=sys.argv[1]; v=json.load(open(p)); v["id"]="stale-fixture"; open(p,"w").write(json.dumps(v))' "$marker"
expected_failure 'not the current beta build' env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:preBetaBuild
cp "$scratch/marker" "$marker"
printf '\nchanged after beta sync\n' >> "$index"
expected_failure 'stale or changed' env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:preBetaBuild
cp "$scratch/index" "$index"
touch "$assets/sonder-beta-unexpected-test-file"
expected_failure 'do not match their seal' env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:preBetaBuild
rm "$assets/sonder-beta-unexpected-test-file"
expected_failure 'Clear stable release signing variables' env SONDER_ANDROID_BETA=1 SONDER_KEYSTORE_PASSWORD=synthetic "${gradle[@]}" :app:assembleBeta
expected_failure 'Build beta and stable release in separate' env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:assembleBeta :app:assembleRelease
expected_failure 'Set SONDER_ANDROID_BETA=1' env -u SONDER_ANDROID_BETA "${gradle[@]}" :app:assembleBeta
expected_failure 'not found' env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:assembleDebug
env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:assemble --dry-run > "$scratch/graph" 2>&1
grep -q ':app:assembleBeta' "$scratch/graph" || { echo 'Aggregate beta assemble omitted beta.' >&2; exit 1; }
if grep -Ei ':app:[^[:space:]]*(debug|release)' "$scratch/graph" | grep -Eiv 'beta' >/dev/null; then echo 'Aggregate beta assemble included a stable app variant.' >&2; exit 1; fi
env -u SONDER_ANDROID_BETA "${gradle[@]}" :app:assemble --dry-run > "$scratch/stable-graph" 2>&1
grep -q ':app:assembleDebug' "$scratch/stable-graph" && grep -q ':app:assembleRelease' "$scratch/stable-graph" || { echo 'The ordinary app variants are missing.' >&2; exit 1; }
if grep -Eiq ':app:[^[:space:]]*beta' "$scratch/stable-graph"; then echo 'Ordinary assemble included the beta variant.' >&2; exit 1; fi
stable_before=$(find app/build/outputs/apk/debug app/build/outputs/apk/release -type f -exec sha256sum {} + 2>/dev/null | sort || true)
env SONDER_ANDROID_BETA=1 "${gradle[@]}" :app:assemble > "$scratch/aggregate" 2>&1
stable_after=$(find app/build/outputs/apk/debug app/build/outputs/apk/release -type f -exec sha256sum {} + 2>/dev/null | sort || true)
[[ $stable_before == "$stable_after" ]] || { echo 'Aggregate beta assemble changed a stable artifact.' >&2; exit 1; }
apk=app/build/outputs/apk/beta/app-beta-unsigned.apk
"$ANDROID_HOME/build-tools/35.0.0/aapt" dump badging "$apk" | grep -q "^package: name='no.pecori.sonder.beta' "
"$ANDROID_HOME/build-tools/35.0.0/aapt" dump xmltree "$apk" AndroidManifest.xml > "$scratch/manifest"
grep -Eq 'android:debuggable.*(0xffffffff|true)' "$scratch/manifest" || { echo 'Expected a debuggable private beta fixture.' >&2; exit 1; }
unzip -p "$apk" assets/capacitor.config.json | python3 -c 'import json,sys; assert json.load(sys.stdin)["android"]["loggingBehavior"] == "none"'
unzip -p "$apk" assets/public/sonder-beta-build.json | python3 -c 'import json,sys; x=json.load(sys.stdin); assert x["beta"] is True and x["files"]'
echo 'Beta variant graph, aggregate artifact, signing and synced asset guards passed.'
