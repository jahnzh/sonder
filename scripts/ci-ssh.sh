#!/usr/bin/env bash
# Run `npm run check` for a committed revision on the WSL host over SSH (issue #23).
#
# Usage: scripts/ci-ssh.sh <commit>
#
# Exit status: 0 passed; 1 the check failed (or its own exit status); 2 usage;
# 3 the host's loopback is broken; 4 the remote run never started or died;
# 5 SSH connectivity was lost after the run began; 6 a Playwright browser is
# missing on the host; 7 WebKit system packages are missing on the host; 8 the
# checkout's filesystem is fuller than SONDER_CI_DISK_MAX_PERCENT (default 90),
# recorded as disk_full before the bundle is made (#791); 124 the wait cap was
# reached.
# Only legacy checks with an unreachable host fall back to a local run. A failure on
# the host is a failure and is never rerun locally. A local run that ends before
# it starts a stage (no stage-started file in its report directory) is recorded
# as result=local_setup_failed, which is no verdict on the commit (#887).
#
# Environment: SONDER_CI_HOST, SONDER_CI_REPO, SONDER_CI_STATUS_CONTEXT,
# SONDER_CI_POST_STATUS (0 skips the GitHub status), SONDER_CI_MAX_WAIT (seconds,
# default 1800 or configured host maxWait), SONDER_CI_POLL_INTERVAL (seconds, default 15),
# SONDER_CI_REMOTE_BASE (unset uses configured host remoteBase or host's ${TMPDIR:-/tmp}),
# SONDER_CI_TMPDIR (unset uses configured host tmpdir),
# SONDER_CI_MAX_PARALLEL (unset uses configured host maxParallel),
# SONDER_CI_HOST_CONFIG (default scripts/ci-hosts.json),
# SONDER_CI_LOOPBACK_PORT (default 4399),
# SONDER_CI_TRACE_TIMEOUT (seconds for the traces' own copy, default 300),
# SONDER_CI_TRACE_KEEP_DAYS and SONDER_CI_TRACE_KEEP_MIB (traces kept on the host, default 7 and 2048),
# SONDER_CI_KNOWN_FAILURES (repository path, default tests/known-failures.wsl-host.json),
# SONDER_CI_ALLOW_STALE_SCRIPTS (1 skips the check that scripts/ci-ssh.sh and scripts/lib match the commit),
# SONDER_CI_DISPATCH (when set, records the finished check on that worker history
# dispatch; a recording failure warns only and never changes the exit code).
#
# No `set -e`: every step handles its own failure so a failing step can never
# skip the code that records the outcome.
set -uo pipefail

usage() {
  echo "Usage: scripts/ci-ssh.sh <commit-sha>" >&2
  exit 2
}

[[ $# -eq 1 ]] || usage

REQUESTED_REF=$1

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT" || exit 1
# shellcheck source=lib/ci-history.sh
source "$ROOT/scripts/lib/ci-history.sh"
# shellcheck source=lib/ci-disk.sh
source "$ROOT/scripts/lib/ci-disk.sh"

SONDER_CI_HOST=${SONDER_CI_HOST:-192.168.1.119}
SONDER_CI_REPO=${SONDER_CI_REPO:-jahnzh/sonder}
SONDER_CI_STATUS_CONTEXT=${SONDER_CI_STATUS_CONTEXT:-ci/ssh}
SONDER_CI_POST_STATUS=${SONDER_CI_POST_STATUS:-1}
POLL_INTERVAL=${SONDER_CI_POLL_INTERVAL:-15}
LOOPBACK_PORT=${SONDER_CI_LOOPBACK_PORT:-4399}
KNOWN_FAILURES=${SONDER_CI_KNOWN_FAILURES:-tests/known-failures.wsl-host.json}
POLL_FAILURE_LIMIT=3
POLL_CALL_TIMEOUT=60
# Hard cap for one scp transfer (the bundle upload, the report download).
TRANSFER_TIMEOUT=${SONDER_CI_TRANSFER_TIMEOUT:-600}
# Traces are copied after the results, for at most this long. ao sends about 60 KB/s to andi, and one failed test's
# trace can take 18 MB. What is not copied stays on the host for a week, up to the size below for all runs together.
TRACE_TIMEOUT=${SONDER_CI_TRACE_TIMEOUT:-300}
TRACE_KEEP_DAYS=${SONDER_CI_TRACE_KEEP_DAYS:-7}
TRACE_KEEP_MIB=${SONDER_CI_TRACE_KEEP_MIB:-2048}
# The run itself is detached, so no SSH call has to stay open for long. Polling calls have a hard cap
# (POLL_CALL_TIMEOUT). Other calls and transfers may take longer while data moves, and a connection that
# goes idle is dropped after about 15 s by ServerAliveInterval and ServerAliveCountMax below.
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=3)

if [[ $(hostname -s) == andi && -z ${SONDER_FLEET_TARGET:-} ]]; then
  exec bash "$ROOT/scripts/ci-run.sh" "$REQUESTED_REF"
fi
WEB_COUNT=0
WEB_INDEX=1
TRACES=""
TRACE_BYTES=0
# 1 while this batch may have traces on the host whose end is not yet in trace-transfer.txt.
TRACES_OPEN=0
RESULTS_OPEN=0
if [[ -n ${SONDER_FLEET_TARGET:-} ]]; then
  source "$ROOT/scripts/lib/fleet.sh" || exit 2
  source "$ROOT/scripts/lib/ci-native.sh" || exit 2
  if [[ ${SONDER_CHECK_LEVEL:-land} == full ]]; then
    source "$ROOT/scripts/lib/full-run.sh" || exit 2
    full_init || exit $?
    full_web_reserve || exit $?
  else
    SONDER_BROWSER_SHARDS=2
    fleet_reserve "sonder-check-${REQUESTED_REF:0:12}" "$SONDER_FLEET_TARGET" 3 3584 7100 || exit $?
  fi
  SONDER_CI_HOST=$FLEET_HOST
  SSH_OPTS=("${FLEET_SSH[@]}" -o ClearAllForwardings=yes)
  SONDER_CI_HOST_CONFIG="$ROOT/scripts/ci-hosts.json"
  if [[ -z ${SONDER_BROWSER_ESTIMATE_SECONDS:-} && ${SONDER_FLEET_ESTIMATE:-} =~ estimate\ ${FLEET_HOST}\ [^$'\n']*browser=([0-9]+)s ]]; then
    SONDER_BROWSER_ESTIMATE_SECONDS=${BASH_REMATCH[1]}
  fi
  echo "started $FLEET_HOST $REQUESTED_REF"
fi

resolve_host_config() {
  local config_file=$1 query_host=$2
  [[ -f "$config_file" ]] || return 0
  node - "$config_file" "$query_host" <<'NODE_EOF'
const fs = require("node:fs");
const configFile = process.argv[2];
const hostQuery = process.argv[3];

let config;
try {
  config = JSON.parse(fs.readFileSync(configFile, "utf8"));
} catch (e) {
  process.exit(0);
}

let entry = null;
if (Array.isArray(config)) {
  entry = config.find(h => h && (h.host === hostQuery || h.name === hostQuery || (Array.isArray(h.aliases) && h.aliases.includes(hostQuery))));
} else if (config && typeof config === "object") {
  if (config[hostQuery]) {
    entry = config[hostQuery];
  } else {
    for (const [key, val] of Object.entries(config)) {
      if (val && typeof val === "object") {
        if (val.host === hostQuery || (Array.isArray(val.aliases) && val.aliases.includes(hostQuery))) {
          entry = val;
          break;
        }
      }
    }
  }
}

if (!entry || typeof entry !== "object") process.exit(0);

const esc = (val) => "'" + String(val).replace(/'/g, "'\\''") + "'";

if (entry.host) console.log(`CONFIG_HOST=${esc(entry.host)}`);
const remoteBase = entry.remoteBase ?? entry.remote_base;
if (remoteBase !== undefined) console.log(`CONFIG_REMOTE_BASE=${esc(remoteBase)}`);
const tmpdir = entry.tmpdir ?? entry.TMPDIR;
if (tmpdir !== undefined) console.log(`CONFIG_TMPDIR=${esc(tmpdir)}`);
const maxWait = entry.maxWait ?? entry.max_wait;
if (maxWait !== undefined) console.log(`CONFIG_MAX_WAIT=${esc(maxWait)}`);
const maxParallel = entry.maxParallel ?? entry.max_parallel;
if (maxParallel !== undefined) console.log(`CONFIG_MAX_PARALLEL=${esc(maxParallel)}`);
// The browser stage's shards on this host: the figure the estimate at dispatch reckons with (check-estimate.mjs),
// so the check runs at the width it was judged at.
const shards = entry.estimate?.shards;
if (Number.isInteger(shards) && shards >= 1 && shards <= 16) console.log(`CONFIG_SHARDS=${esc(shards)}`);
// The interpreter the check runs the worker's Python tests with on this host (scripts/setup-check-python.sh): with it
// named, those tests fail instead of being skipped when it cannot run them.
if (typeof entry.workerPython === "string" && entry.workerPython) console.log(`CONFIG_WORKER_PYTHON=${esc(entry.workerPython)}`);
// Whether that interpreter has torch, so that the 33 tests needing it run and fail instead of skip (#878). A host
// says so either way; "0" is a stated gap that the check's summary names.
if (typeof entry.workerTorch === "boolean") console.log(`CONFIG_WORKER_TORCH=${entry.workerTorch ? 1 : 0}`);
NODE_EOF
}

HOST_CONFIG_FILE=${SONDER_CI_HOST_CONFIG:-$ROOT/scripts/ci-hosts.json}
CONFIG_HOST=""
CONFIG_REMOTE_BASE=""
CONFIG_TMPDIR=""
CONFIG_MAX_WAIT=""
CONFIG_MAX_PARALLEL=""
CONFIG_SHARDS=""
CONFIG_WORKER_PYTHON=""
CONFIG_WORKER_TORCH=""

if [[ -f "$HOST_CONFIG_FILE" ]]; then
  eval "$(resolve_host_config "$HOST_CONFIG_FILE" "$SONDER_CI_HOST")"
fi

if [[ -n "$CONFIG_HOST" ]]; then
  [[ -z ${SONDER_FLEET_TARGET:-} || $CONFIG_HOST == "$FLEET_HOST" ]] || exit 2
  SONDER_CI_HOST=$CONFIG_HOST
fi

if [[ -v SONDER_CI_REMOTE_BASE ]]; then
  REMOTE_BASE=$SONDER_CI_REMOTE_BASE
else
  REMOTE_BASE=${CONFIG_REMOTE_BASE:-}
fi

if [[ -v SONDER_CI_TMPDIR ]]; then
  REMOTE_TMPDIR=$SONDER_CI_TMPDIR
else
  REMOTE_TMPDIR=${CONFIG_TMPDIR:-}
fi

if [[ -v SONDER_CI_MAX_WAIT ]]; then
  MAX_WAIT=$SONDER_CI_MAX_WAIT
elif [[ -n "${SONDER_CI_HOST_MAX_WAIT:-}" ]]; then
  # The dispatcher's reading of the host's cap (scripts/ci-run.sh).
  MAX_WAIT=$SONDER_CI_HOST_MAX_WAIT
elif [[ -n "${CONFIG_MAX_WAIT:-}" ]]; then
  MAX_WAIT=$CONFIG_MAX_WAIT
else
  MAX_WAIT=1800
fi

if [[ -v SONDER_CI_MAX_PARALLEL ]]; then
  MAX_PARALLEL=$SONDER_CI_MAX_PARALLEL
elif [[ -n "${CONFIG_MAX_PARALLEL:-}" ]]; then
  MAX_PARALLEL=$CONFIG_MAX_PARALLEL
else
  MAX_PARALLEL=1
fi

[[ $MAX_WAIT =~ ^[0-9]+$ ]] || { echo "[ci-ssh] SONDER_CI_MAX_WAIT must be whole seconds" >&2; exit 2; }
[[ $POLL_INTERVAL =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "[ci-ssh] SONDER_CI_POLL_INTERVAL must be a number of seconds" >&2; exit 2; }
[[ $LOOPBACK_PORT =~ ^[0-9]+$ ]] || { echo "[ci-ssh] SONDER_CI_LOOPBACK_PORT must be a port number" >&2; exit 2; }
[[ $TRACE_TIMEOUT =~ ^[1-9][0-9]*$ && $TRACE_KEEP_DAYS =~ ^[0-9]+$ && $TRACE_KEEP_MIB =~ ^[0-9]+$ ]] \
  || { echo "[ci-ssh] SONDER_CI_TRACE_TIMEOUT, SONDER_CI_TRACE_KEEP_DAYS and SONDER_CI_TRACE_KEEP_MIB must be whole numbers" >&2; exit 2; }
[[ $MAX_PARALLEL =~ ^[0-9]+$ ]] || { echo "[ci-ssh] SONDER_CI_MAX_PARALLEL must be a whole number" >&2; exit 2; }
# The list path goes into the remote command line, so keep it to a plain relative path.
[[ $KNOWN_FAILURES =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ && $KNOWN_FAILURES != *..* ]] \
  || { echo "[ci-ssh] SONDER_CI_KNOWN_FAILURES must be a relative repository path" >&2; exit 2; }

if ! FULL_SHA=$(git rev-parse --verify "${REQUESTED_REF}^{commit}" 2>/dev/null); then
  echo "[ci-ssh] Invalid commit ref: ${REQUESTED_REF}" >&2
  exit 1
fi

# This runner executes the checkout's own scripts, not the target commit's. When
# they differ (a worktree behind or ahead of the commit) the run could fail in
# seconds or test the wrong thing, so refuse with a clear message instead.
if [[ ${SONDER_CI_ALLOW_STALE_SCRIPTS:-0} != 1 ]] \
  && ! git diff --quiet "$FULL_SHA" -- scripts/ci-ssh.sh scripts/lib 2>/dev/null; then
  echo "[ci-ssh] Refusing to run: scripts/ci-ssh.sh or scripts/lib in this checkout differ from commit ${FULL_SHA:0:7}." >&2
  echo "[ci-ssh] Run it from a checkout of that commit (or rebase onto it), or set SONDER_CI_ALLOW_STALE_SCRIPTS=1 to override." >&2
  exit 2
fi

ARTIFACT_ROOT="$ROOT/artifacts/ci/${FULL_SHA}"
RUN_ID="sonder-ci-$(date -u +%Y%m%dT%H%M%SZ)-$$"
LOCAL_REPORT_DIR="$ARTIFACT_ROOT/${RUN_ID}"
if (( WEB_COUNT )); then export SONDER_WEB_RUN="run-$RUN_ID"; fi
mkdir -p "$LOCAL_REPORT_DIR"
echo $$ >"$LOCAL_REPORT_DIR/ci-ssh.pid"

REMOTE_RUN_DIR=""
BUNDLE_PATH=""
RESULT=""

log() {
  echo "[ci-ssh] $*"
}

post_commit_status() {
  local state=$1
  local description=$2
  [[ $SONDER_CI_POST_STATUS == 0 ]] && return 0
  if ! command -v gh >/dev/null 2>&1; then
    log "gh not available; skipping commit status (${state}: ${description})"
    return 0
  fi
  if ! gh api "repos/${SONDER_CI_REPO}/statuses/${FULL_SHA}" \
    -f state="$state" \
    -f context="$SONDER_CI_STATUS_CONTEXT" \
    -f description="$description" >/dev/null 2>&1; then
    log "Could not post commit status for ${FULL_SHA} (${state})"
  fi
}

# remote_bash <step> [arg...]: run the script on stdin on the host as
# `bash -s -- <step> arg...`. The step name stays visible on the command line.
remote_command() {
  local cmd="bash -s --" arg
  if [[ -n ${SONDER_FLEET_TARGET:-} && ( $1 == browser_check || $1 == setup ) ]]; then
    cmd="$(fleet_command)$cmd"
  fi
  for arg in "$@"; do cmd+=" $(printf '%q' "$arg")"; done
  printf '%s' "$cmd"
}

remote_bash() {
  local prefix=()
  if (( WEB_COUNT )); then prefix=(full_timeout 210 750); fi
  "${prefix[@]}" ssh "${SSH_OPTS[@]}" "$SONDER_CI_HOST" "$(remote_command "$@")"
}

# Same, with a hard cap so a hung connection counts as a failed call.
remote_bash_capped() {
  local prefix=(timeout "$POLL_CALL_TIMEOUT")
  if (( WEB_COUNT )); then
    case $1 in
      cleanup) prefix=(full_timeout 20 20) ;;
      has_report) prefix=(full_timeout 160 15) ;;
      traces) prefix=(full_timeout 85 15) ;;
      *) prefix=(full_timeout 210 "$POLL_CALL_TIMEOUT") ;;
    esac
  fi
  "${prefix[@]}" ssh "${SSH_OPTS[@]}" "$SONDER_CI_HOST" "$(remote_command "$@")"
}

record_result() {
  local mode=$1 result=$2 exit_code=$3
  RESULT=$result
  mkdir -p "$LOCAL_REPORT_DIR"
  cat >"$LOCAL_REPORT_DIR/ci-ssh-result.txt" <<EOF
mode=${mode}
host=${SONDER_CI_HOST}
commit=${FULL_SHA}
exit_code=${exit_code}
result=${result}
recorded_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF
  [[ -z ${CUT_OFF:-} ]] || echo "cut_off=${CUT_OFF}" >>"$LOCAL_REPORT_DIR/ci-ssh-result.txt"
}

host_reachable() {
  local prefix=()
  if (( WEB_COUNT )); then prefix=(full_timeout 210 30); fi
  "${prefix[@]}" ssh "${SSH_OPTS[@]}" "$SONDER_CI_HOST" true 2>/dev/null
}

# A closed local port must refuse the connection at once. On a host whose
# loopback is broken it times out and Playwright's readiness probe waits forever.
# Returns 0 when healthy, 3 when the loopback is broken, anything else when the
# SSH call itself failed.
preflight_loopback() {
  local out rc
  out=$(remote_bash loopback_probe "$LOOPBACK_PORT" <<'REMOTE'
port=$2
start=$(date +%s%N)
timeout 4 bash -c "exec 3<>/dev/tcp/127.0.0.1/$port" 2>/dev/null
rc=$?
elapsed_ms=$(( ($(date +%s%N) - start) / 1000000 ))
echo "loopback_probe port=$port rc=$rc elapsed_ms=$elapsed_ms"
if [ "$rc" -eq 124 ] || [ "$elapsed_ms" -ge 2000 ]; then
  exit 3
fi
exit 0
REMOTE
  )
  rc=$?
  [[ -n $out ]] && log "$out"
  return "$rc"
}

# The local check works in the run's own directory: it takes over a directory that holds only this script's pid file
# (check-local.mjs). A check that ends without having started a stage (no stage-started file: a refused directory, a
# bad argument, a port that could not be leased, a snapshot that could not be made) has judged nothing, so it is
# recorded as local_setup_failed, which scripts/ci-run.sh does not count as a failed check of the commit; the
# check's own sentence about it is in the log above. The exit status stays the check's own.
run_local_check() {
  local exit_code
  log "Running npm run check locally for ${FULL_SHA}"
  SONDER_CHECK_LOCAL_FALLBACK=1 npm run check -- --ref "$FULL_SHA" --output-dir "$LOCAL_REPORT_DIR"
  exit_code=$?
  if [[ $exit_code == 0 ]] && ! verify_plan; then exit_code=1; fi
  if [[ $exit_code -eq 0 ]]; then
    record_result local_fallback passed 0
  elif [[ ! -f $LOCAL_REPORT_DIR/stage-started ]]; then
    log "The local check ended (exit ${exit_code}) before it started a stage; that is no verdict on the commit"
    record_result local_fallback local_setup_failed "$exit_code"
  else
    record_result local_fallback failed "$exit_code"
  fi
  return "$exit_code"
}

# Gates the run: returns 0 when every Playwright browser the lockfile expects is
# installed and the WebKit system packages are present, 5 when SSH failed, 6 when
# `npm ci` failed or a browser location is missing, 7 when WebKit system packages
# are missing. Read-only on the host: it never runs Playwright's
# install-dependencies.sh, which would call `sudo apt-get install` itself.
check_playwright_browsers_on_host() {
  local record_file="$LOCAL_REPORT_DIR/playwright-browsers-check.txt"
  local out rc packages
  log "Checking Playwright browsers on ${SONDER_CI_HOST} against the lockfile"
  mkdir -p "$LOCAL_REPORT_DIR"
  out=$(remote_bash browser_check "$REMOTE_RUN_DIR" "${REMOTE_TMPDIR:-}" <<'REMOTE' 2>&1
run_dir=$2
remote_tmpdir=${3:-}
if [ -n "$remote_tmpdir" ]; then
  export TMPDIR="$remote_tmpdir"
fi
cd "$run_dir/checkout" || exit 1
echo "checked_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if ! timeout 600 npm ci --silent >"$run_dir/browser-check-npm.log" 2>&1; then
  tail -n 20 "$run_dir/browser-check-npm.log"
  echo "playwright_browser_check=error (npm ci failed)"
  exit 10
fi
timeout 120 npx playwright install --dry-run >"$run_dir/dry-run.txt" 2>&1
missing=0
total=0
webkit_dirs=""
for path in $(sed -n 's/.*Install location:[[:space:]]*\([^[:space:]]*\).*/\1/p' "$run_dir/dry-run.txt" | sort -u); do
  total=$((total + 1))
  if [ -d "$path" ]; then
    echo "present $path"
    case "$path" in */webkit-*) webkit_dirs="$webkit_dirs $path" ;; esac
  else
    echo "missing $path"; missing=$((missing + 1))
  fi
done
echo "expected_install_locations=$total"
echo "missing_install_locations=$missing"
if [ "$total" -eq 0 ] || [ "$missing" -gt 0 ]; then
  echo "playwright_browser_check=fail"
  exit 10
fi
echo "playwright_browser_check=pass"
# WebKit system packages: read the package list from Playwright's script and test
# it with a read-only dpkg-query. The script itself is never run.
need=""
for dir in $webkit_dirs; do
  script="$dir/minibrowser-wpe/install-dependencies.sh"
  list=$(sed -n 's/^REQUIREDPACKAGES="\(.*\)"$/\1/p' "$script" 2>/dev/null)
  if [ -z "$list" ]; then
    echo "webkit_package_check=error (no package list in $script)"
    exit 11
  fi
  installed=$(dpkg-query --show --showformat='${binary:Package} ${db:Status-Status}\n' 2>/dev/null)
  for pkg in $list; do
    grep -qxF "$pkg installed" <<<"$installed" || need="$need $pkg"
  done
done
need=$(printf '%s\n' $need | sort -u | tr '\n' ' ')
need=${need% }
if [ -n "$need" ]; then
  echo "webkit_missing_packages=$need"
  echo "webkit_package_check=fail"
  exit 11
fi
echo "webkit_package_check=pass"
exit 0
REMOTE
  )
  rc=$?
  {
    echo "host=${SONDER_CI_HOST}"
    echo "commit=${FULL_SHA}"
    printf '%s\n' "$out"
  } >"$record_file"
  printf '%s\n' "$out"
  case "$rc" in
    0) return 0 ;;
    10)
      log "Host failure: Playwright browsers are missing or could not be checked on ${SONDER_CI_HOST}. Missing locations:"
      printf '%s\n' "$out" | sed -n 's/^missing /  /p' | sed 's/^/[ci-ssh]/'
      log "Run 'npx playwright install' in the lockfile's version on the host, then rerun. Record: ${record_file}"
      record_result remote host_browsers_missing 6
      return 6
      ;;
    11)
      packages=$(printf '%s\n' "$out" | sed -n 's/^webkit_missing_packages=//p')
      log "Host failure: WebKit system packages are missing on ${SONDER_CI_HOST}: ${packages:-unknown (see ${record_file})}"
      [[ -n $packages ]] && log "Install them on the host, then rerun: sudo apt-get install --no-install-recommends ${packages}"
      record_result remote host_webkit_packages_missing 7
      return 7
      ;;
    *)
      log "Host failure: the browser check could not run (ssh status ${rc})"
      record_result remote host_connectivity_lost 5
      return 5
      ;;
  esac
}

# Best effort and idempotent: stop only this run's process group and remove only
# this run's directory on the host.
cleanup_remote() {
  [[ -n $REMOTE_RUN_DIR ]] || return 0
  local dir=$REMOTE_RUN_DIR script out rc line
  if (( WEB_COUNT )) && [[ -z ${FULL_ACTIVE:-} || $FULL_ACTIVE != "$FLEET_ID" || $FLEET_HOST != ao ]]; then
    log "No active ao lease. Deferring removal of $dir"
    traces_unconfirmed "$dir" "the run directory was not removed"
    return 1
  fi
  if [[ -n ${SONDER_FLEET_TARGET:-} && ${FLEET_IN_USE:-0} == 1 ]]; then
    fleet_cleanup || { traces_unconfirmed "$dir" "the run directory was not removed"; return 1; }
    FLEET_IN_USE=0
  fi
  script=$(declare -f set_aside_traces set_aside_results prune_traces; cat <<'REMOTE'
run_dir=$2 open=$4 results_open=$7 found="" no_store="" results="" kept="" state=""
case "$run_dir" in
  */sonder-ci-*) ;;
  *) echo "refusing to clean $run_dir"; exit 1 ;;
esac
if [ -s "$run_dir/check.pid" ]; then
  pid=$(cat "$run_dir/check.pid")
  if kill -0 "$pid" 2>/dev/null && tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -qF "$run_dir"; then
    pgid=$(ps -o pgid= -p "$pid" | tr -d ' ')
    if [ "$pgid" = "$pid" ]; then kill -TERM -- "-$pid" 2>/dev/null; else kill -TERM "$pid" 2>/dev/null; fi
    for _ in $(seq 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    if kill -0 "$pid" 2>/dev/null; then
      if [ "$pgid" = "$pid" ]; then kill -KILL -- "-$pid" 2>/dev/null; else kill -KILL "$pid" 2>/dev/null; fi
    fi
  fi
fi
# The check wrote the name of its own checkout folder in the report directory, which can be moved next.
checkout=$(cat "$run_dir/report/checkout-dir" 2>/dev/null)
# Traces and results that no copy has dealt with yet must outlive the run directory. Their lines go out before the
# deletes, which can take long; a line that says they were deleted goes out after them.
[ "$open" != 1 ] || found=$(set_aside_traces "$run_dir" "$3" stopped)
[ "$results_open" != 1 ] || results=$(set_aside_results "$run_dir" "$3")
kept="${run_dir%/*}/ci-traces-kept/${run_dir##*/}-$3"
if [ -d "$kept" ]; then state=$(prune_traces "${kept%/*}" "$5" "$6" "${kept##*/}"); fi
for line in "$found" "$results"; do
  case "$line" in
    "") ;;
    *" $kept" | *" $kept/uncounted-results") echo "$line $state" ;;
    *) no_store="$no_store$line no_store
" ;;
  esac
done
# What the check left running in its own checkout folder: Playwright starts its web server in a process group of
# its own, so the kill above does not reach it when the check was killed before it could stop it itself (ten such
# servers stood on lisa for up to 27 hours, each holding its port).
case "$checkout" in
  /*/sonder-local-check-*)
    for proc in /proc/[0-9]*; do
      cwd=$(readlink "$proc/cwd" 2>/dev/null) || continue
      cwd=${cwd% (deleted)}
      case "$cwd" in "$checkout" | "$checkout"/*) kill -KILL "${proc#/proc/}" 2>/dev/null ;; esac
    done
    rm -rf "$checkout"
    ;;
esac
rm -rf "$run_dir" || exit 1
printf %s "$no_store"
REMOTE
  )
  out=$(remote_bash_capped cleanup "$dir" "$WEB_INDEX" "${TRACES_OPEN:-1}" "$TRACE_KEEP_DAYS" "$TRACE_KEEP_MIB" "${RESULTS_OPEN:-1}" <<<"$script")
  rc=$?
  while IFS= read -r line; do
    if [[ $line =~ ^traces\ ([0-9]+)\ (/[^ ]+)\ ([a-z_]+)$ ]]; then
      settle_traces "${BASH_REMATCH[3]}" "host=$SONDER_CI_HOST path=${BASH_REMATCH[2]} bytes=${BASH_REMATCH[1]}" "the run ended before they were copied"
    elif [[ $line =~ ^results\ ([0-9]+)\ (/[^ ]+)\ ([a-z_]+)$ ]]; then
      local open=$TRACES_OPEN
      settle_traces "${BASH_REMATCH[3]}" "what=results host=$SONDER_CI_HOST path=${BASH_REMATCH[2]} bytes=${BASH_REMATCH[1]}" "the run ended before they were copied; they do not count as a result"
      TRACES_OPEN=$open
      RESULTS_OPEN=0
    elif [[ $line == split\ * ]]; then
      note_split "$line"
    elif [[ -n $line ]]; then
      log "$line"
    fi
  done <<<"$out"
  if (( rc != 0 )); then traces_unconfirmed "$dir" "the clean-up did not finish"; fi
  if (( rc == 0 )); then REMOTE_RUN_DIR=""; fi
  return "$rc"
}

remove_bundle() {
  [[ -n $BUNDLE_PATH ]] && rm -f "$BUNDLE_PATH"
  BUNDLE_PATH=""
  return 0
}

remove_pid_file() {
  [[ -n ${LOCAL_REPORT_DIR:-} && -f $LOCAL_REPORT_DIR/ci-ssh.pid ]] && rm -f "$LOCAL_REPORT_DIR/ci-ssh.pid"
  return 0
}

on_signal() {
  trap '' INT TERM
  if (( WEB_COUNT )); then exec >>"$LOCAL_REPORT_DIR/interrupted.log" 2>&1; fi
  log "Interrupted; cleaning up the remote run"
  local code=$1
  if (( WEB_COUNT )); then
    full_incomplete interrupted "$code"
    code=$?
  else
    cleanup_remote
  fi
  remove_bundle
  remove_pid_file
  exit "$code"
}

# Prints one state line: `exited <code>`, `running`, `gone <what>` or `dead`.
# The probe itself always exits 0, so a non-zero ssh status means the call failed.
probe_remote() {
  remote_bash_capped probe "$REMOTE_RUN_DIR" <<'REMOTE'
run_dir=$2
read_exit() {
  local v
  v=$(cat "$run_dir/check.exit" 2>/dev/null) || return 1
  case "$v" in ''|*[!0-9]*) return 1 ;; esac
  echo "exited $v"
}
if read_exit; then exit 0; fi
if [ ! -d "$run_dir" ]; then echo "gone run-dir"; exit 0; fi
if [ ! -s "$run_dir/check.pid" ]; then echo "gone pid-file"; exit 0; fi
pid=$(cat "$run_dir/check.pid")
if kill -0 "$pid" 2>/dev/null && tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -qF "$run_dir"; then
  echo running
  exit 0
fi
# The run may have written its exit status between the first read and the pid test.
if read_exit; then exit 0; fi
echo dead
exit 0
REMOTE
}

# Wait for the remote run. Sets WAIT_RESULT (exited|died|connectivity|timeout),
# REMOTE_EXIT and WAIT_DETAIL.
wait_for_remote() {
  local deadline=$((SECONDS + MAX_WAIT)) failures=0 out rc state attempt
  WAIT_RESULT=""
  REMOTE_EXIT=""
  WAIT_DETAIL=""
  while true; do
    if (( WEB_COUNT )) && ! full_limit 210 1 >/dev/null 2>&1; then
      WAIT_RESULT=timeout
      WAIT_DETAIL="lease transfer and cleanup reserve reached"
      return
    fi
    # During exec (setsid -> nohup -> bash, or the final mv), /proc can
    # briefly return an empty cmdline. Confirm a dead PID before cleanup.
    for attempt in 1 2; do
      out=$(probe_remote 2>/dev/null)
      rc=$?
      state=${out##*$'\n'}
      [[ $rc -eq 0 && $state == dead ]] || break
    done
    if [[ $rc -ne 0 || -z $state ]]; then
      failures=$((failures + 1))
      log "Remote status call failed (${failures}/${POLL_FAILURE_LIMIT})"
      if (( failures >= POLL_FAILURE_LIMIT )); then
        WAIT_RESULT=connectivity
        WAIT_DETAIL="${POLL_FAILURE_LIMIT} consecutive SSH calls to ${SONDER_CI_HOST} failed"
        return
      fi
    else
      failures=0
      case "$state" in
        "exited "*) WAIT_RESULT=exited; REMOTE_EXIT=${state#exited }; return ;;
        gone*|dead) WAIT_RESULT=died; WAIT_DETAIL=$state; return ;;
        running) ;;
        *)
          failures=$((failures + 1))
          log "Unexpected remote status '${state}' (${failures}/${POLL_FAILURE_LIMIT})"
          if (( failures >= POLL_FAILURE_LIMIT )); then
            WAIT_RESULT=connectivity
            WAIT_DETAIL="unreadable remote status: ${state}"
            return
          fi
          ;;
      esac
    fi
    if (( SECONDS >= deadline )); then
      WAIT_RESULT=timeout
      WAIT_DETAIL="no result after ${MAX_WAIT}s"
      return
    fi
    local pause=$POLL_INTERVAL
    if (( WEB_COUNT )); then
      local left
      left=$(full_limit 210 15 2>/dev/null) || continue
      if (( ${pause%%.*} >= left )); then pause=$left; fi
    fi
    sleep "$pause" & wait $!
  done
}

transfer() {
  local reserve=$1
  shift
  if (( WEB_COUNT )); then
    full_timeout "$reserve" "$TRANSFER_TIMEOUT" scp "$@"
  else
    timeout "$TRANSFER_TIMEOUT" scp "$@"
  fi
}

# Runs on the host: set_aside_traces <run dir> <batch> [stopped] moves the traces out of the report directory (a rename) to
# ci-traces-kept beside the run directory. When that cannot be used they go to traces-aside in the run directory, so
# that they never travel with the results. Prints `traces <bytes> <path>` when there are any, and before it
# `split <bytes> <path>` for those that could not be moved when others could. With `stopped` the check no longer runs,
# and what it left in the checkout of a full check goes too: the traces of an earlier batch wait there for the last one.
set_aside_traces() {
  local kept="${1%/*}/ci-traces-kept/${1##*/}-$2" aside="$1/traces-aside" dir
  if [ "${3:-}" = stopped ]; then
    for dir in "$1"/sonder-local-check-full/test-results*; do
      [ -d "$dir" ] && [ -n "$(ls -A "$dir")" ] || continue
      # Not beside those of the report, which can have the same names.
      { mkdir -p -m 700 "${kept%/*}" "$kept" "$kept/checkout" && mv "$dir" "$kept/checkout/"; } 2>/dev/null ||
        { mkdir -p "$aside/checkout" && mv "$dir" "$aside/checkout/"; }
    done
  fi
  for dir in "$1"/report/test-results* "$1"/report/playwright-report "$1"/report/blob-report "$1"/report/artifacts "$aside"/*; do
    [ -d "$dir" ] && [ -n "$(ls -A "$dir")" ] || continue
    if { mkdir -p -m 700 "${kept%/*}" "$kept" && mv "$dir" "$kept/"; } 2>/dev/null; then continue; fi
    case "$dir" in "$aside"/*) ;; *) mkdir -p "$aside" && mv "$dir" "$aside/" ;; esac
  done
  rmdir "$kept/checkout" "$kept" "$aside" 2>/dev/null
  if [ -d "$kept" ] && [ -d "$aside" ]; then echo "split $(du -sb "$aside" | cut -f1) $aside"; fi
  for dir in "$kept" "$aside"; do
    if [ -d "$dir" ]; then echo "traces $(du -sb "$dir" | cut -f1) $dir"; return 0; fi
  done
}

# Runs on the host: set_aside_results <run dir> <batch> moves the report directory and the log to uncounted-results in
# the same set, for a person to read: nothing takes a verdict from there. Prints `results <bytes> <path>` when there
# are any, with the run directory as the path when they could not be moved.
set_aside_results() {
  local kept="${1%/*}/ci-traces-kept/${1##*/}-$2" to item there=""
  to="$kept/uncounted-results"
  for item in "$1/report" "$1/check.log"; do
    if [ -d "$item" ]; then [ -n "$(ls -A "$item")" ] || continue; else [ -s "$item" ] || continue; fi
    there="$to"
    { mkdir -p -m 700 "${kept%/*}" "$kept" "$to" && mv "$item" "$to/"; } 2>/dev/null || { there=$1; break; }
  done
  [ -z "$there" ] || echo "results $(du -sb "$there" | cut -f1) $there"
}

# Runs on the host: prune_traces <root> <days> <MiB> <name> deletes the sets past their age and then the oldest past
# the total size. Prints what became of the named set: kept, expired or size (deleted here for that limit), or missing.
prune_traces() {
  local root=$1 oldest=$(($(date +%s) - $2 * 86400)) max=$(($3 * 1024)) total=0 state=kept mtime dir size why
  while read -r mtime dir; do
    size=$(du -sk "$dir" 2>/dev/null | cut -f1)
    if [ "${mtime%.*}" -lt "$oldest" ]; then
      why=expired
    elif [ $((total + ${size:-0})) -gt "$max" ]; then
      why=size
    else
      total=$((total + ${size:-0}))
      continue
    fi
    rm -rf "$dir"
    [ "$dir" != "$root/$4" ] || state=$why
  done < <(find "$root" -mindepth 1 -maxdepth 1 -type d -name 'sonder-ci-*' -printf '%T@ %p\n' 2>/dev/null | sort -rn)
  if [ "$state" = kept ] && [ ! -d "$root/$4" ]; then state=missing; fi
  rmdir "$root" 2>/dev/null
  echo "$state"
}

# The results: JSON, logs, receipts and dist.tar. The traces are set aside first, so that their size cannot hold up
# the results. When this step fails, cleanup_remote sets them aside before it deletes the run directory.
retrieve_report() {
  mkdir -p "$LOCAL_REPORT_DIR"
  local copied=1 out script
  TRACES=""
  log "Retrieving report from ${SONDER_CI_HOST}"
  script=$(declare -f set_aside_traces; cat <<'REMOTE'
test -d "$2/report" || exit 1
set_aside_traces "$2" "$3"
exit 0
REMOTE
  )
  if out=$(remote_bash_capped has_report "$REMOTE_RUN_DIR" "$WEB_INDEX" <<<"$script"); then
    if [[ $out =~ (^|$'\n')(split\ [^$'\n']+) ]]; then note_split "${BASH_REMATCH[2]}"; fi
    out=${out##*$'\n'}
    if [[ $out =~ ^traces\ ([0-9]+)\ (/[^ ]+)$ ]]; then
      TRACE_BYTES=${BASH_REMATCH[1]}
      TRACES=${BASH_REMATCH[2]}
    elif [[ $WAIT_RESULT == exited ]] && (( WEB_INDEX >= WEB_COUNT )); then
      # A check that still runs copies its traces only when cleanup_remote stops it, and an earlier batch leaves them
      # in its checkout for the last one.
      TRACES_OPEN=0
    fi
    if transfer 115 -C -q "${SSH_OPTS[@]}" -r "${SONDER_CI_HOST}:${REMOTE_RUN_DIR}/report/." "$LOCAL_REPORT_DIR/"; then
      copied=0
    else
      log "Could not retrieve the report directory"
    fi
  else
    echo "remote report directory missing" >"$LOCAL_REPORT_DIR/remote-error.txt"
  fi
  local file="$LOCAL_REPORT_DIR/remote-check.log"
  if (( WEB_COUNT )); then file="$LOCAL_REPORT_DIR/web-lease-$WEB_INDEX.log"; fi
  if ! transfer 85 -C -q "${SSH_OPTS[@]}" "${SONDER_CI_HOST}:${REMOTE_RUN_DIR}/check.log" "$file" 2>/dev/null; then
    log "Could not retrieve the remote log"
    if (( WEB_COUNT )); then copied=1; fi
  fi
  if (( WEB_COUNT )); then
    cat "$file" >>"$LOCAL_REPORT_DIR/remote-check.log" || copied=1
    log "transfer batch=$WEB_INDEX lease=$FLEET_ID report_and_log_exit=$copied"
  fi
  # A check that still runs writes its last results when cleanup_remote stops it.
  if (( copied == 0 )) && [[ $WAIT_RESULT == exited ]]; then RESULTS_OPEN=0; fi
  return "$copied"
}

# trace_store <root> prune|delete|keep <name>: on the host, delete the named set (delete: its copy has arrived), then
# apply the limits. Prints what became of the named set (prune_traces).
trace_store() {
  local script
  script=$(declare -f prune_traces; cat <<'REMOTE'
root=$2 action=$3 name=$4
case "$root" in */ci-traces-kept) ;; *) exit 1 ;; esac
case "$action:$name" in delete:sonder-ci-*) rm -rf "${root:?}/$name" ;; esac
prune_traces "$root" "$5" "$6" "$name"
REMOTE
  )
  remote_bash_capped traces "$1" "$2" "$3" "$TRACE_KEEP_DAYS" "$TRACE_KEEP_MIB" <<<"$script"
}

note_traces() {
  mkdir -p "$LOCAL_REPORT_DIR"
  log "Traces of batch $WEB_INDEX: $*"
  echo "batch=$WEB_INDEX $*" >>"$LOCAL_REPORT_DIR/trace-transfer.txt"
}

# note_split <line of set_aside_traces>: a part of the traces is not in ci-traces-kept with the rest.
note_split() {
  local bytes path
  read -r _ bytes path <<<"$1"
  note_traces "state=not_copied host=$SONDER_CI_HOST path=$path bytes=$bytes reason=\"could not be moved to ci-traces-kept with the others\" (deleted with the run directory)"
}

# settle_traces <state from the host> <host= path= bytes=> <reason>: note the end of traces that were not copied.
settle_traces() {
  local lost
  TRACES_OPEN=0
  case $1 in
    kept)
      note_traces "state=kept $2 reason=\"$3\""
      local path=${2#* path=}
      note_traces "fetch: scp -r $SONDER_CI_HOST:${path% bytes=*}/. <directory> (deleted after $TRACE_KEEP_DAYS days, or sooner when newer ones need the $TRACE_KEEP_MIB MiB)"
      return 0
      ;;
    size) lost="deleted on the host: kept traces may take $TRACE_KEEP_MIB MiB in total" ;;
    expired) lost="deleted on the host: older than $TRACE_KEEP_DAYS days" ;;
    missing) lost="no longer on the host, cause unknown; another run may have pruned them" ;;
    no_store) lost="deleted with the run directory: ci-traces-kept cannot be used on the host" ;;
    *)
      TRACES_OPEN=1
      note_traces "state=unconfirmed $2 reason=\"$3\" (they should still be on the host, but it did not answer)"
      return 0
      ;;
  esac
  note_traces "state=lost $2 reason=\"$3\" ($lost)"
}

# The clean-up said nothing about traces that may be there: name the places to look, once for each run directory.
traces_unconfirmed() {
  [[ ${TRACES_OPEN:-1} == 1 || ${RESULTS_OPEN:-1} == 1 ]] && [[ ${TRACES_UNCONFIRMED:-} != "$1" ]] || return 0
  TRACES_UNCONFIRMED=$1
  note_traces "state=unconfirmed host=$SONDER_CI_HOST path=$1 reason=\"$2\" (traces and results that were not copied, if any, are in its report, traces-aside or sonder-local-check-full directory, or in ${1%/*}/ci-traces-kept/${1##*/}-$WEB_INDEX)"
}

# The traces, after the results and separately. Never part of the verdict: every outcome is written to the log and to
# trace-transfer.txt, and the function always succeeds. $1 is the exit status of the results' copy: when that failed,
# the link is not tried again with something larger.
retrieve_traces() {
  [[ -n $TRACES ]] || return 0
  local path=$TRACES partial="$LOCAL_REPORT_DIR/traces-incomplete-$WEB_INDEX" cap=$TRACE_TIMEOUT rc=0 reason state
  # Without a usable ci-traces-kept the traces are still in the run directory. cleanup_remote then notes their end.
  local in_store=1
  if [[ $path == */traces-aside ]]; then in_store=0; fi
  TRACES=""
  local where="host=$SONDER_CI_HOST path=$path bytes=$TRACE_BYTES"
  if [[ $1 != 0 ]]; then
    reason="not tried, the results did not arrive"
  else
    note_traces "state=started $where"
    mkdir -p "$partial"
    # Traces are zip files, so compressing them again gains nothing.
    if (( WEB_COUNT )); then
      full_timeout 105 "$cap" scp -q "${SSH_OPTS[@]}" -r "$SONDER_CI_HOST:$path/." "$partial/" || rc=$?
    else
      if [[ -n ${SONDER_FLEET_TARGET:-} ]] && (( FLEET_END - $(date +%s) - 180 < cap )); then
        cap=$((FLEET_END - $(date +%s) - 180))
      fi
      if (( cap < 1 )); then rc=124; else timeout -k 2 "$cap" scp -q "${SSH_OPTS[@]}" -r "$SONDER_CI_HOST:$path/." "$partial/" || rc=$?; fi
    fi
    if (( rc == 0 )); then
      if cp -a "$partial/." "$LOCAL_REPORT_DIR/"; then
        rm -rf "$partial"
        note_traces "state=copied bytes=$TRACE_BYTES"
        TRACES_OPEN=0
        (( ! in_store )) || trace_store "${path%/*}" delete "${path##*/}" >/dev/null 2>&1 || log "Could not delete the copied traces on $SONDER_CI_HOST"
        return 0
      fi
      reason="could not store them here"
    elif (( rc == 124 || rc == 137 )); then
      reason="too slow, stopped at the time limit"
    else
      reason="copy failed with status $rc"
    fi
    reason+="; $(basename "$partial") holds a part, its last file can be cut short"
  fi
  if (( ! in_store )); then
    note_traces "state=not_copied $where reason=\"$reason\""
    return 0
  fi
  state=$(trace_store "${path%/*}" keep "${path##*/}" 2>/dev/null) || state=""
  settle_traces "$state" "$where" "$reason"
  return 0
}

cleanup_stale_remote_dirs() {
  log "Cleaning stale temporary directories on ${SONDER_CI_HOST}"
  remote_bash_capped cleanup_stale "$REMOTE_BASE" "${REMOTE_TMPDIR:-}" "${SONDER_CI_REMOTE_TMP:-/tmp}" "${SONDER_CI_CLEANUP_MIN_AGE_MINUTES:-120}" <<'REMOTE'
base=$2
tmpdir=$3
remote_tmp=${4:-/tmp}
min_age_minutes=${5:-120}
user_id=$(id -u)

bases=()
[[ -n "$base" && -d "$base" ]] && bases+=("$base")
[[ -n "$tmpdir" && -d "$tmpdir" ]] && bases+=("$tmpdir")
[[ -n "$remote_tmp" && -d "$remote_tmp" ]] && bases+=("$remote_tmp")

seen=()
for b in "${bases[@]}"; do
  real_b=$(readlink -f "$b" 2>/dev/null || echo "$b")
  skip=0
  for s in "${seen[@]}"; do
    if [[ "$s" == "$real_b" ]]; then skip=1; break; fi
  done
  [[ $skip -eq 1 ]] && continue
  seen+=("$real_b")

  while IFS= read -r -d '' d; do
    [[ -n "$d" && -d "$d" ]] || continue
    [[ "$d" == "$real_b" ]] && continue

    if [ -s "$d/check.pid" ]; then
      pid=$(cat "$d/check.pid" 2>/dev/null) || pid=""
      if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
        state=""
        if [ -f "/proc/$pid/stat" ]; then
          state=$(awk '{ sub(/^.*\) /, ""); print substr($0, 1, 1) }' "/proc/$pid/stat" 2>/dev/null) || state=""
        fi
        if [[ -z "$state" || "$state" != "Z" ]]; then
          continue
        fi
      fi
    fi

    if command -v pgrep >/dev/null 2>&1; then
      if pgrep -f "$d" >/dev/null 2>&1; then
        continue
      fi
    fi

    rm -rf "$d" 2>/dev/null || true
  done < <(find "$real_b" -mindepth 1 -maxdepth 1 -user "$user_id" -type d -name "sonder-*" ! -name "sonder-port-leases" -mmin "+${min_age_minutes}" -print0 2>/dev/null)
done
exit 0
REMOTE
  return 0
}

release_web() {
  if (( WEB_COUNT )); then full_release; else fleet_cli release "$FLEET_ID" >&2; fi
}

run_web_job() {
  local rc
  log "Starting the check on ${SONDER_CI_HOST}"
  TRACES_OPEN=1
  RESULTS_OPEN=1
  # The wrapper must not run under `set -e`: a failing check still has to write
  # check.exit, or the wait loop can only conclude that the run died.
  # The host's shard count (its `estimate.shards`), unless the caller set one for this run.
  # The dispatcher's estimate of the browser stage (ci-run.sh): past 1.5 times it the check stops that stage as too slow (#904).
  local limits=""
  if [[ -n ${SONDER_FLEET_TARGET:-} ]]; then
    limits=$(fleet_command detached)
    local cores
    cores=$(fleet_cores)
    if [[ -n $cores ]]; then limits+=" --setenv=SONDER_PIN_CORES=$cores"; fi
    if (( WEB_COUNT )); then
      local remaining
      remaining=$(full_limit 210 "$SONDER_CI_MAX_WAIT") || return 124
      if (( remaining < SONDER_BROWSER_ESTIMATE_SECONDS )); then
        full_incomplete remote_setup_failed 4
        return $?
      fi
      MAX_WAIT=$remaining
      limits+=" --setenv=SONDER_WEB_BATCH=$WEB_INDEX/$WEB_COUNT --setenv=SONDER_WEB_SECONDS=$remaining --setenv=SONDER_WEB_RUN=$SONDER_WEB_RUN --setenv=SONDER_WEB_LEASES=$SONDER_WEB_LEASES"
    fi
    if [[ ${SONDER_SPLIT_ANDROID:-} == 1 ]]; then
      [[ $FLEET_HOST == ao ]] || return 2
      limits+=" --setenv=SONDER_SPLIT_ANDROID=1"
    fi
    # The system check interpreters lack our pinned CPU torch wheel.
    SONDER_WORKER_PYTHON="$REMOTE_RUN_DIR/python/bin/python3"
    SONDER_WORKER_TORCH=1
  fi
  remote_bash start "$REMOTE_RUN_DIR" "$FULL_SHA" "$KNOWN_FAILURES" "${REMOTE_TMPDIR:-}" "${SONDER_BROWSER_SHARDS:-$CONFIG_SHARDS}" "${SONDER_WORKER_PYTHON:-${SONDER_CI_REMOTE_PYTHON:-$CONFIG_WORKER_PYTHON}}" "${SONDER_WORKER_TORCH:-${SONDER_CI_REMOTE_TORCH:-$CONFIG_WORKER_TORCH}}" "${SONDER_BROWSER_ESTIMATE_SECONDS:-}" "${SONDER_CHECK_LEVEL:-}" "$limits" <<'REMOTE'
run_dir=$2 sha=$3 known_failures=$4 remote_tmpdir=${5:-} shards=${6:-} worker_python=${7:-} worker_torch=${8:-} browser_estimate=${9:-} level=${10:-}
cd "$run_dir/checkout" || exit 1
rm -f "$run_dir/check.exit" "$run_dir/check.pid"
prefix=()
if [[ -n ${11:-} ]]; then
  # Generated locally by fleet_command. Expand PATH on the host.
  read -ra prefix <<<"${11}"
  prefix+=(--setenv="PATH=$PATH")
  if [[ -n ${PLAYWRIGHT_FIREFOX_PULSE_SERVER:-} ]]; then
    prefix+=("--setenv=PLAYWRIGHT_FIREFOX_PULSE_SERVER=$PLAYWRIGHT_FIREFOX_PULSE_SERVER")
  fi
fi
setsid nohup "${prefix[@]}" bash -c '
  if [ -n "$5" ]; then export TMPDIR="$5"; fi
  if [ -n "$6" ]; then export SONDER_BROWSER_SHARDS="$6"; fi
  if [ -n "$7" ]; then export SONDER_WORKER_PYTHON="$7"; fi
  if [ -n "$8" ]; then export SONDER_WORKER_TORCH="$8"; fi
  if [ -n "$9" ]; then export SONDER_BROWSER_ESTIMATE_SECONDS="$9"; fi
  if [ -n "${10}" ]; then export SONDER_CHECK_LEVEL="${10}"; fi
  if [[ -n ${SONDER_WEB_SECONDS:-} ]]; then export SONDER_WEB_UNTIL=$(($(date +%s) + SONDER_WEB_SECONDS)); fi
  if [[ $7 == "${PWD%/*}/python/bin/python3" ]]; then
    cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
    echo "cpu.max=$(cat "$cg/cpu.max") memory.max=$(cat "$cg/memory.max") memory.swap.max=$(cat "$cg/memory.swap.max")"
    source scripts/lib/fleet.sh || exit 4
    trap fleet_metrics EXIT
    if [[ -n ${SONDER_PIN_CORES:-} ]]; then fleet_pin "$SONDER_PIN_CORES"; fi
    if [[ -n ${SONDER_WEB_BATCH:-} ]]; then
      echo "batch=$SONDER_WEB_BATCH run=$SONDER_WEB_RUN sha=$1 lease=${SONDER_WEB_LEASES##*,}"
    fi
    [[ ${SONDER_WEB_BATCH:-1/1} != 1/* ]] || bash scripts/setup-fleet-python.sh "${7%/bin/python3}" || {
      echo 4 >"$3.tmp" && mv "$3.tmp" "$3"
      exit 4
    }
  fi
  nice -n 10 npm run check -- --ref "$1" --known-failures "$4" --output-dir "$2"
  rc=$?
  if [[ -n ${cg:-} ]]; then
    echo "elapsed=${SECONDS}s"
    fleet_metrics
    trap - EXIT
  fi
  echo "$rc" >"$3.tmp" && mv "$3.tmp" "$3"
' _ "$sha" "$run_dir/report" "$run_dir/check.exit" "$known_failures" "$remote_tmpdir" "$shards" "$worker_python" "$worker_torch" "$browser_estimate" "$level" >"$run_dir/check.log" 2>&1 </dev/null &
echo $! >"$run_dir/check.pid"
REMOTE
  rc=$?
  if [[ $rc -ne 0 ]]; then
    log "Could not start the check on the host (status ${rc})"
    cleanup_remote
    if [[ $rc -eq 255 ]]; then record_result remote host_connectivity_lost 5; return 5; fi
    record_result remote remote_setup_failed 4
    return 4
  fi

  log "Waiting for the check (cap ${MAX_WAIT}s, poll every ${POLL_INTERVAL}s)"
  wait_for_remote
  return 0
}

# Runs the whole remote flow and returns the final exit status.
run_remote_check() {
  local rc bundle_name=repo.bundle result exit_code report_transfer=1

  if [[ -n ${SONDER_FLEET_TARGET:-} ]]; then
    FLEET_IN_USE=1
  else
    cleanup_stale_remote_dirs
  fi

  # A full disk fails the bundle and reads like a host failure (#791): say so.
  ci_disk_guard "$ROOT" ci-ssh
  if [[ $? -eq 1 ]]; then
    record_result remote disk_full "$CI_DISK_FULL_EXIT"
    return "$CI_DISK_FULL_EXIT"
  fi

  BUNDLE_PATH="$ARTIFACT_ROOT/${RUN_ID}.bundle"
  log "Creating git bundle for ${FULL_SHA}"
  if ! git bundle create "$BUNDLE_PATH" "$FULL_SHA" HEAD refs/remotes/origin/main >/dev/null 2>&1; then
    log "Could not create the git bundle"
    record_result remote host_bundle_failed 1
    return 1
  fi

  REMOTE_RUN_DIR=$(remote_bash make_run_dir "$REMOTE_BASE" "${REMOTE_TMPDIR:-}" <<'REMOTE'
base=$2
remote_tmpdir=${3:-}
if [ -z "$base" ]; then
  base=${remote_tmpdir:-${TMPDIR:-/tmp}}
fi
mktemp -d "$base/sonder-ci-XXXXXXXX"
REMOTE
  )
  rc=$?
  if [[ $rc -ne 0 || -z $REMOTE_RUN_DIR ]]; then
    REMOTE_RUN_DIR=""
    log "Could not create a run directory on ${SONDER_CI_HOST} (ssh status ${rc})"
    record_result remote host_connectivity_lost 5
    return 5
  fi
  log "Remote run directory: ${SONDER_CI_HOST}:${REMOTE_RUN_DIR}"
  trace_store "${REMOTE_RUN_DIR%/*}/ci-traces-kept" prune "" >/dev/null 2>&1 || log "Could not prune kept traces on ${SONDER_CI_HOST}"

  if ! transfer 210 -q "${SSH_OPTS[@]}" "$BUNDLE_PATH" "${SONDER_CI_HOST}:${REMOTE_RUN_DIR}/${bundle_name}"; then
    log "Could not copy the bundle to ${SONDER_CI_HOST}"
    cleanup_remote
    record_result remote host_connectivity_lost 5
    return 5
  fi

  remote_bash setup "$REMOTE_RUN_DIR" "$FULL_SHA" "$bundle_name" <<'REMOTE'
set -euo pipefail
run_dir=$2 sha=$3 bundle=$4
git clone -q "$run_dir/$bundle" "$run_dir/checkout"
git -C "$run_dir/checkout" fetch -q "$run_dir/$bundle" refs/remotes/origin/main:refs/remotes/origin/main
git -C "$run_dir/checkout" -c advice.detachedHead=false checkout -q "$sha"
REMOTE
  rc=$?
  if [[ $rc -ne 0 ]]; then
    log "Remote checkout failed (status ${rc})"
    cleanup_remote
    if [[ $rc -eq 255 ]]; then record_result remote host_connectivity_lost 5; return 5; fi
    record_result remote remote_setup_failed 4
    return 4
  fi

  if [[ ${SONDER_CI_PLAN:-} == *'"browser":"skip"'* ]]; then
    log "No browser stage in the committed plan"
    rc=0
  else
    check_playwright_browsers_on_host
    rc=$?
  fi
  if [[ $rc -ne 0 ]]; then
    cleanup_remote
    return "$rc"
  fi

  while true; do
    run_web_job || {
      rc=$?
      if (( WEB_INDEX > 1 )); then full_incomplete host_connectivity_lost 5; return $?; fi
      cleanup_remote
      return "$rc"
    }
    if (( ! WEB_COUNT )); then break; fi
    retrieve_report
    report_transfer=$?
    if [[ $WAIT_RESULT != exited ]]; then
      retrieve_traces "$report_transfer"
      break
    fi
    local web_ok=1
    if (( report_transfer != 0 )) || ! full_evidence web "$REMOTE_EXIT"; then web_ok=0; fi
    # The checkpoint is on disk now. The time limit leaves the later jobs their windows.
    retrieve_traces "$report_transfer"
    if (( ! web_ok )); then
      full_incomplete remote_setup_failed 4
      return $?
    fi
    if (( WEB_INDEX == WEB_COUNT )); then break; fi
    full_release || { full_incomplete host_connectivity_lost 5; return $?; }
    ((WEB_INDEX++))
    if ! full_web_reserve; then
      full_incomplete host_admission_timeout 75
      return $?
    fi
  done

  case "$WAIT_RESULT" in
    exited)
      exit_code=$REMOTE_EXIT
      result=$([[ $exit_code -eq 0 ]] && echo passed || echo remote_check_failed)
      if (( ! WEB_COUNT )); then
        retrieve_report
        report_transfer=$?
        retrieve_traces "$report_transfer"
      fi
      ;;
    died)
      log "Host failure: the remote run is gone without writing check.exit (${WAIT_DETAIL})"
      exit_code=4
      result=remote_run_died
      if (( ! WEB_COUNT )); then retrieve_report; retrieve_traces "$?"; fi
      ;;
    connectivity)
      log "Host failure: lost SSH connectivity while waiting (${WAIT_DETAIL}); the host verdict is unknown and the check is not rerun locally"
      exit_code=5
      result=host_connectivity_lost
      ;;
    timeout)
      log "Host failure: timed out waiting for the remote check (${WAIT_DETAIL})"
      exit_code=124
      result=timeout
      if (( ! WEB_COUNT )); then retrieve_report; retrieve_traces "$?"; fi
      # Which stage was running and how far it had come, from the log just fetched (#845).
      CUT_OFF=$(node --input-type=module -e '
          const { cutOffSummary } = await import(process.argv[1]);
          const { readFileSync } = await import("node:fs");
          console.log(cutOffSummary(readFileSync(process.argv[2], "utf8")));
        ' "$ROOT/scripts/check-local-support.mjs" "$LOCAL_REPORT_DIR/remote-check.log" 2>/dev/null) || CUT_OFF=""
      [[ -z $CUT_OFF ]] || log "The check was ${CUT_OFF}"
      ;;
  esac

  if (( WEB_COUNT )) && [[ $WAIT_RESULT != exited ]]; then
    full_incomplete "$result" "$exit_code"
    return $?
  fi
  if [[ ${SONDER_SPLIT_ANDROID:-} == 1 && $exit_code == 0 ]]; then
    log "Missing split Android handoff"
    result=remote_setup_failed
    exit_code=4
  elif [[ ${SONDER_SPLIT_ANDROID:-} == 1 && $exit_code == 76 ]]; then
    # Never hold ao while waiting for an exclusive native slot.
    local native_error=web_release_failed verdict
    result=host_connectivity_lost
    exit_code=5
    if cleanup_remote && release_web; then
      trap - EXIT
      native_error=invalid_input
      rc=4
      if (( report_transfer == 0 )); then
        run_native_stage
        rc=$?
        if (( WEB_COUNT )) && [[ $FLEET_HOST == lisa && ${FLEET_IN_USE:-0} == 1 ]]; then
          if ! full_release; then
            native_error=transfer_failed
            rc=4
          fi
          # A failed release cannot authorize an unchecked JUnit verdict.
          if ! full_evidence native "$FLEET_ID"; then
            if (( rc == 255 )); then
              full_incomplete host_connectivity_lost 5
            else
              full_incomplete remote_setup_failed 4
            fi
            return $?
          fi
        fi
      fi
      case $rc in
        75) result=host_admission_timeout; exit_code=75; native_error=$result ;;
        255) [[ $native_error != transfer_failed ]] || native_error=host_connectivity_lost ;;
        *) result=remote_setup_failed; exit_code=4 ;;
      esac
    fi
    # A setup or parser exit is not a test verdict. Preserve an independently
    # verified failure from ao even when Lisa could not finish.
    if verdict=$(node "$ROOT/scripts/ci-native.mjs" "$LOCAL_REPORT_DIR" finish "$native_error"); then
      case $verdict in
        passed) result=passed; exit_code=0 ;;
        failed) result=remote_check_failed; exit_code=1 ;;
      esac
    fi
  fi
  if [[ $exit_code == 0 ]] && ! verify_plan; then
    result=remote_check_failed
    exit_code=1
  fi
  record_result remote "$result" "$exit_code"
  cleanup_remote
  return "$exit_code"
}

trap 'on_signal 130' INT
trap 'on_signal 143' TERM

log "Stop this run: npm run ci:stop -- ${FULL_SHA} (pid $$, ${LOCAL_REPORT_DIR}/ci-ssh.pid)"
post_commit_status pending "CI running on ${SONDER_CI_HOST}"

FINAL_EXIT=0
DESCRIPTION=""
if host_reachable; then
  log "SSH reachable at ${SONDER_CI_HOST}"
  if [[ ${SONDER_CI_PLAN:-} == *'"browser":"skip"'* ]]; then
    rc=0
  else
    preflight_loopback
    rc=$?
  fi
  if [[ $rc -eq 0 ]]; then
    run_remote_check
    FINAL_EXIT=$?
    remove_bundle
    if [[ $FINAL_EXIT -ne 0 ]]; then
      log "Remote check failed with exit code ${FINAL_EXIT} (no local rerun)"
      case "$RESULT" in
        host_browsers_missing) DESCRIPTION="CI host failure: Playwright browsers missing" ;;
        host_webkit_packages_missing) DESCRIPTION="CI host failure: WebKit system packages missing" ;;
        disk_full) DESCRIPTION="CI refused: disk full on the checkout's filesystem" ;;
        remote_run_died | remote_setup_failed | host_bundle_failed) DESCRIPTION="CI host failure: ${RESULT//_/ }" ;;
        host_connectivity_lost) DESCRIPTION="CI host failure: SSH connectivity lost" ;;
        timeout) DESCRIPTION="CI host failure: timed out after ${MAX_WAIT}s${CUT_OFF:+, ${CUT_OFF}}"; DESCRIPTION=${DESCRIPTION:0:140} ;;
        *) DESCRIPTION="CI failed on ${SONDER_CI_HOST}" ;;
      esac
    fi
  elif [[ $rc -eq 3 ]]; then
    log "Host failure: the loopback on ${SONDER_CI_HOST} is broken. A connection to the closed local port ${LOOPBACK_PORT} was not refused within 2 s, so Playwright's readiness probe would wait forever. On WSL this is mirrored networking: switch to NAT with a port forward, reapplied after each WSL restart (#23 section 1c)."
    record_result remote host_loopback_broken 3
    FINAL_EXIT=3
    DESCRIPTION="CI host failure: loopback broken"
  else
    log "Host failure: the loopback preflight could not run (ssh status ${rc})"
    record_result remote host_connectivity_lost 5
    FINAL_EXIT=5
    DESCRIPTION="CI host failure: SSH connectivity lost"
  fi
elif [[ -n ${SONDER_FLEET_TARGET:-} ]]; then
  record_result remote host_connectivity_lost 5
  FINAL_EXIT=5
  DESCRIPTION="Fleet host unreachable"
else
  log "SSH unreachable at ${SONDER_CI_HOST}; falling back to local check"
  run_local_check
  FINAL_EXIT=$?
  if [[ $RESULT == local_setup_failed ]]; then
    DESCRIPTION="CI host failure: the local check did not start"
  else
    DESCRIPTION="CI failed (local fallback)"
  fi
fi

# The exit status is authoritative, but a report that says the check failed
# overrides an exit status of 0.
if [[ $FINAL_EXIT -eq 0 ]] && [[ -f "${REPORT_JSON:=$LOCAL_REPORT_DIR/report.json}" ]] \
  && ! node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).ok?0:1)' "$REPORT_JSON" 2>/dev/null; then
  log "Report says the check failed although the exit status was 0"
  FINAL_EXIT=1
  DESCRIPTION="CI failed on ${SONDER_CI_HOST}"
fi

if [[ $FINAL_EXIT -eq 0 ]]; then
  post_commit_status success "CI passed for ${FULL_SHA:0:7}"
else
  post_commit_status failure "${DESCRIPTION:-CI failed} (${FULL_SHA:0:7})"
fi

log "Artifacts: ${LOCAL_REPORT_DIR}"
record_history_check ci:ssh
remove_pid_file
[[ -z ${SONDER_FLEET_TARGET:-} ]] || echo "finished $FLEET_HOST $FULL_SHA exit=$FINAL_EXIT"
exit "$FINAL_EXIT"
