# Only sourced for andi's full run. One snapshot on ao, one independent
# reservation per batch. Never keep a lease while waiting in the FIFO.
full_init() {
  local estimate log_plan
  [[ ${SONDER_FULL_DEADLINE_MS:-} =~ ^[1-9][0-9]*$ && $SONDER_FLEET_TARGET == ao && ${SONDER_SPLIT_ANDROID:-} == 1 ]] || return 2
  [[ $SONDER_FLEET_ESTIMATE =~ estimate\ ao\ [^$'\n']*browser=([0-9]+)s ]] || {
    echo "Missing ao full estimate" >&2; return 2;
  }
  estimate=${BASH_REMATCH[1]}
  local plan
  plan=$(node scripts/lib/full-budget.mjs plan "$estimate") || return 2
  read -r WEB_COUNT SONDER_BROWSER_SHARDS SONDER_BROWSER_ESTIMATE_SECONDS WEB_SECONDS <<<"$plan"
  WEB_INDEX=1
  export SONDER_WEB_COUNT=$WEB_COUNT SONDER_WEB_LEASES=""
  SONDER_CI_MAX_WAIT=${SONDER_CI_MAX_WAIT:-$((WEB_SECONDS - 120))}
  [[ $SONDER_CI_MAX_WAIT =~ ^[1-9][0-9]*$ ]] &&
    (( SONDER_CI_MAX_WAIT >= WEB_SECONDS - 120 && SONDER_CI_MAX_WAIT <= 6000 )) || return 2
  log_plan="batches=$WEB_COUNT shards=$SONDER_BROWSER_SHARDS web_seconds=$WEB_SECONDS deadline_ms=$SONDER_FULL_DEADLINE_MS"
  echo "full plan $log_plan"
}

full_reserve() {
  local label=$1 host=$2 cpu=$3 mib=$4 seconds=$5 i wait
  local windows=()
  if [[ $host == ao ]]; then
    for ((i=WEB_INDEX; i<=WEB_COUNT; i++)); do windows+=("$WEB_SECONDS"); done
  fi
  windows+=(900)
  wait=$(node scripts/lib/full-budget.mjs wait "${windows[@]}") || return 75
  SONDER_CI_QUEUE_TIMEOUT=$wait fleet_reserve "$label" "$host" "$cpu" "$mib" "$seconds" || return $?
  FULL_UNTIL=$(node scripts/lib/full-budget.mjs verify "$FLEET_END" "${windows[@]}") || return 75
  FULL_ACTIVE=$FLEET_ID
}

# All local SSH and SCP calls share one shrinking window. The reserve is
# the time still needed for later transfers, confirmed stop and release.
full_limit() {
  [[ -n ${FULL_ACTIVE:-} && $FULL_ACTIVE == "$FLEET_ID" ]] || return 75
  node "$ROOT/scripts/lib/full-budget.mjs" limit "$FULL_UNTIL" "$FLEET_END" "$1" "$2"
}

full_timeout() {
  local limit
  limit=$(full_limit "$1" "$2") || return 124
  shift 2
  timeout -k 2 "$limit" "$@"
}

full_web_reserve() {
  local label="sonder-check-${REQUESTED_REF:0:12}-web-$WEB_INDEX-of-$WEB_COUNT"
  full_reserve "$label" ao 5 6144 "$WEB_SECONDS" || return $?
  [[ ,$SONDER_WEB_LEASES, != *",$FLEET_ID,"* ]] || return 75
  SONDER_WEB_LEASES="${SONDER_WEB_LEASES:+$SONDER_WEB_LEASES,}$FLEET_ID"
  FLEET_IN_USE=1
}

full_release() {
  local caught="" rc=0
  # Bash runs a signal's trap after the command it waits for. Without this it would come between the release and
  # `trap - EXIT`, and release the lease a second time.
  trap 'caught=130' INT
  trap 'caught=143' TERM
  full_release_once || rc=$?
  trap 'on_signal 130' INT
  trap 'on_signal 143' TERM
  [[ -z $caught ]] || on_signal "$caught"
  return "$rc"
}

full_release_once() {
  if [[ ${FLEET_IN_USE:-0} == 1 ]]; then
    fleet_cleanup || return 1
    FLEET_IN_USE=0
  fi
  fleet_cli release "$FLEET_ID" >&2 || return 1
  FULL_ACTIVE=""
  trap - EXIT
  echo "released host=$FLEET_HOST id=$FLEET_ID"
}

full_evidence() {
  node "$ROOT/scripts/lib/full-browser.mjs" "$LOCAL_REPORT_DIR" "$@"
}

# Save both aliases even when no further slot is available. An incomplete
# run cannot pass, but an already established failure still judges the SHA.
full_incomplete() {
  local reason=$1 code=$2 verdict
  if verdict=$(full_evidence incomplete "$reason") && [[ $verdict == failed ]]; then
    reason=remote_check_failed
    code=1
  fi
  record_result remote "$reason" "$code"
  cleanup_remote
  return "$code"
}
