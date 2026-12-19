#!/usr/bin/env bash
# Run on the Android build host. The caller supplies a freshly unpacked git archive.
set -euo pipefail
umask 077

STAGE=$1
CACHE=$2
BETA_BASELINE=$3
BETA_HISTORY_ACTION=${4:-}
[[ $STAGE =~ ^/home/jahn/sonder-ci-tmp/sonder-beta-stage\.[A-Za-z0-9]+$ && $CACHE =~ ^/home/jahn/sonder-ci-tmp/sonder-beta-cache-[a-z0-9]{8,40}$ ]] || { echo 'Invalid private beta build paths' >&2; exit 1; }
[[ -z $BETA_BASELINE || $BETA_BASELINE == "$STAGE/baseline.apk" ]] || { echo 'Invalid beta baseline path' >&2; exit 1; }
[[ ( -z $BETA_BASELINE && -z $BETA_HISTORY_ACTION ) || ( -n $BETA_BASELINE && ( $BETA_HISTORY_ACTION == --initialize || $BETA_HISTORY_ACTION == --adopt-history ) ) ]] || { echo 'Invalid beta history action' >&2; exit 1; }
[[ -d $STAGE && ! -L $STAGE && $(stat -c '%u:%a' "$STAGE") == "$EUID:700" ]] || { echo 'Beta build stage is not private' >&2; exit 1; }
source ~/.profile >/dev/null 2>&1 || true
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Android/Sdk}
# Never connect this build to a daemon left by an earlier invocation. Gradle's
# dependency and build caches remain reusable in this private home.
export GRADLE_USER_HOME="$CACHE/gradle-home-scoped-v2"
export npm_config_cache="$CACHE/npm-cache"
export ANDROID_USER_HOME="$CACHE/android-user"
unset ANDROID_SDK_HOME ANDROID_PREFS_ROOT
export TMPDIR="$STAGE/tmp"
export JAVA_TOOL_OPTIONS="-Duser.home=$CACHE/java-user"
mkdir -p "$TMPDIR" "$ANDROID_USER_HOME" "$CACHE/java-user"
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
SCOPE=''
SCOPE_DESCRIPTION=''

# A scope belongs only to this build. Detached descendants stay in its cgroup.
run_scoped() {
  local record scope load
  record=$(mktemp "$STAGE/scope.XXXXXXXX")
  scope="sonder-android-build-${record##*.}.scope"
  load=$(timeout 5s systemctl --user show "$scope" --property=LoadState --value) || { rm "$record"; return 1; }
  if [[ $load != not-found ]]; then
    rm "$record"
    echo 'Refusing to reuse an existing Android Gradle scope' >&2
    return 1
  fi
  printf '%s\n' "$scope" > "$record"
  SCOPE=$scope
  SCOPE_DESCRIPTION="Sonder Android build ${record##*.}"
  systemd-run --user --scope --quiet --unit "$scope" --description "$SCOPE_DESCRIPTION" "$@" 9>&-
}

# Return 0 if empty, 1 if our scope is populated, and 2 if ownership or state is unknown.
scope_state() {
  local load description tasks
  [[ -n $SCOPE ]] || return 0
  load=$(timeout 2s systemctl --user show "$SCOPE" --property=LoadState --value) || return 2
  [[ $load == not-found ]] && return 0
  [[ $load == loaded ]] || return 2
  description=$(timeout 2s systemctl --user show "$SCOPE" --property=Description --value) || return 2
  [[ $description == "$SCOPE_DESCRIPTION" ]] || return 2
  tasks=$(timeout 2s systemctl --user show "$SCOPE" --property=TasksCurrent --value) || return 2
  [[ $tasks =~ ^[0-9]+$ ]] || return 2
  (( tasks == 0 )) && return 0
  return 1
}

stop_owned_scope() {
  local state signal
  for signal in TERM KILL; do
    state=0
    scope_state || state=$?
    (( state == 0 )) && return 0
    (( state == 1 )) || return 1
    # The description was checked above; never signal an unverified or older scope.
    timeout 2s systemctl --user kill --kill-whom=all --signal="$signal" "$SCOPE" || true
    sleep 1
  done
  scope_state
}
WORKLOAD_STARTED=0
cleanup() {
  local rc=$?
  local clean=1
  trap - EXIT INT TERM HUP
  if (( WORKLOAD_STARTED )); then
    touch "$CACHE/cleanup-pending"
    if stop_owned_scope; then
      rm "$CACHE/cleanup-pending"
    else
      echo 'Could not stop and verify the owned build scope; inspect cleanup-pending' >&2
      clean=0
    fi
  fi
  (( clean )) && touch "$STAGE/finished"
  (( clean )) || rc=1
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 124' INT TERM HUP
[[ ! -e $CACHE/cleanup-pending ]] || { echo 'Previous Android build cleanup needs inspection' >&2; exit 1; }
# Refuse before rsync can delete or overwrite an unexpected key or signing configuration.
for dir in "$WORK" "$STAGE/source"; do
  unexpected=$(find "$dir" \( -iname 'keystore.properties' -o -iname 'signing.properties' -o -iname 'key.properties' \
    -o -iname '*.jks' -o -iname '*.keystore' -o -iname '*.p12' -o -iname '*.pfx' \
    -o -iname '*.pk8' -o -iname '*.pem' -o -iname '*.key' -o -iname '*.der' \) -print -quit)
  [[ -z $unexpected ]] || { echo "Unexpected signing file in Android build directory: $unexpected" >&2; exit 1; }
done

# Keep all build steps inside one scope, including npm and source synchronization,
# so a lost SSH connection cannot leave an untracked child before Gradle starts.
build_workload() {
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
  --exclude='[Ss][Ii][Gg][Nn][Ii][Nn][Gg].[Pp][Rr][Oo][Pp][Ee][Rr][Tt][Ii][Ee][Ss]' \
  --exclude='[Kk][Ee][Yy].[Pp][Rr][Oo][Pp][Ee][Rr][Tt][Ii][Ee][Ss]' \
  --exclude='*.[Jj][Kk][Ss]' --exclude='*.[Kk][Ee][Yy][Ss][Tt][Oo][Rr][Ee]' \
  --exclude='*.[Pp]12' --exclude='*.[Pp][Ff][Xx]' --exclude='*.[Pp][Kk]8' \
  --exclude='*.[Pp][Ee][Mm]' --exclude='*.[Kk][Ee][Yy]' --exclude='*.[Dd][Ee][Rr]' \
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
unset VITE_SONDER_ANDROID_BETA SONDER_ANDROID_BETA
BETA_HISTORY="$HOME/.local/state/sonder-beta/version-ledger"
if [[ -n $BETA_BASELINE ]]; then
  VERSION_CODE=$(PYTHONDONTWRITEBYTECODE=1 python3 scripts/android-beta-version.py "$HOME/.local/share/sonder-beta/signing" "$ANDROID_HOME/build-tools/35.0.0" "$BETA_HISTORY" "$BETA_HISTORY_ACTION" "$BETA_BASELINE")
else
  VERSION_CODE=$(PYTHONDONTWRITEBYTECODE=1 python3 scripts/android-beta-version.py "$HOME/.local/share/sonder-beta/signing" "$ANDROID_HOME/build-tools/35.0.0" "$BETA_HISTORY")
fi
printf '%s\n' "$VERSION_CODE" > "$STAGE/version-code"
VITE_SONDER_ANDROID_BETA=1 npm run build 9>&-
npx cap sync android 9>&-
printf '[beta] web build and Capacitor sync: %s ms\n' "$(( $(date +%s%3N) - start ))"
start=$(date +%s%3N)
cd android
SONDER_ANDROID_BETA=1 SONDER_VERSION_CODE="$VERSION_CODE" nice -n 10 bash ./gradlew --no-daemon --max-workers=2 --stacktrace assembleBeta
printf '[beta] Gradle: %s ms\n' "$(( $(date +%s%3N) - start ))"
APK=app/build/outputs/apk/beta/app-beta-unsigned.apk
[[ -f $APK ]] || { echo 'Expected an unsigned beta APK' >&2; exit 1; }
cp "$APK" "$STAGE/unsigned.apk"
bash "$WORK/scripts/android-beta-sign.sh" "$STAGE" "$VERSION_CODE"

}

# Refuse to run when the host cannot provide cgroup ownership tracking.
command -v systemd-run >/dev/null && timeout 5s systemctl --user show app.slice --property=LoadState --value >/dev/null || { echo 'User systemd scopes are required for Android build cleanup' >&2; exit 1; }
export STAGE CACHE BETA_BASELINE BETA_HISTORY_ACTION WORK
WORKLOAD_STARTED=1
run_scoped bash -euo pipefail -c "$(declare -f build_workload); build_workload"
