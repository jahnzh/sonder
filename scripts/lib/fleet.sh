# Shared andi-ops FIFO. Only trusted Sonder jobs run outside the offline sandbox.
# A reservation is accounting only. Each consumer must also limit its actual work.
fleet_cli() {
  local binary=fleet
  if ! command -v fleet >/dev/null; then binary="$HOME/.local/bin/fleet"; fi
  if [[ $1 == release && -n ${FULL_ACTIVE:-} && $2 == "$FULL_ACTIVE" ]] && (( ${WEB_COUNT:-0} )); then
    full_timeout 5 12 "$binary" "$@"
  else
    "$binary" "$@"
  fi
}

fleet_reserve() {
  local label=$1 host=$2 cpu=$3 mib=$4 seconds=$5 arch=any allocation fields
  local flags=()
  case $host in
    lisa) arch=x86_64; flags+=(--exclusive) ;;
    ao) arch=aarch64 ;;
    *) echo "unsupported fleet host: $host" >&2; return 2 ;;
  esac
  echo "queued $label host=$host cpu=$cpu mib=$mib" >&2
  allocation=$(fleet_cli reserve --label "$label" --host "$host" --arch "$arch" --cpu "$cpu" --mib "$mib" \
    "${flags[@]}" --seconds "$seconds" --wait "${SONDER_CI_QUEUE_TIMEOUT:-3600}") || return $?
  fields=$(node -e '
    const [raw, host, cpu, mib, label] = process.argv.slice(1);
    const a = JSON.parse(raw);
    if (!/^[a-f0-9]{32}$/.test(a.id) || !["ao","lisa"].includes(a.host) ||
        a.host !== host || a.exclusive !== (host === "lisa") ||
        a.arch !== (host === "ao" ? "aarch64" : "x86_64") ||
        a.cpu !== +cpu || a.mib !== +mib || a.label !== "manual:" + label ||
        !Number.isSafeInteger(a.end) || a.end < Date.now()/1000 + 120) process.exit(75);
    console.log(a.id, a.host, a.end);
  ' "$allocation" "$host" "$cpu" "$mib" "$label") || {
    # An unexpected allocation may still be ours. Release only a matching
    # label and ID, before any job could have started.
    local rejected
    if rejected=$(node -e '
      const a = JSON.parse(process.argv[1]);
      if (a.label !== "manual:" + process.argv[2] || !/^[a-f0-9]{32}$/.test(a.id)) process.exit(1);
      console.log(a.id);
    ' "$allocation" "$label"); then
      fleet_cli release "$rejected" >&2 || true
    fi
    echo "fleet returned an invalid allocation for $label" >&2
    return 75
  }
  read -r FLEET_ID FLEET_HOST FLEET_END <<<"$fields"
  FLEET_CPU=$cpu FLEET_MIB=$mib
  FLEET_SSH=(-o BatchMode=yes -o ForwardAgent=no -o ForwardX11=no -o StrictHostKeyChecking=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=3)
  trap fleet_finish EXIT
  fleet_cli verify "$FLEET_ID" >/dev/null || return 75
  echo "admitted $label host=$FLEET_HOST id=$FLEET_ID expires=$FLEET_END" >&2
}

fleet_finish() {
  if [[ ${FLEET_IN_USE:-0} == 1 ]] && ! fleet_cleanup; then
    echo "cleanup unconfirmed, retaining $FLEET_ID until expiry" >&2
    return
  fi
  fleet_cli release "$FLEET_ID" >&2 || echo "release failed for $FLEET_ID" >&2
}

fleet_cleanup() {
  local stop=(timeout 30)
  if (( ${WEB_COUNT:-0} )); then stop=(full_timeout 45 30); fi
  "${stop[@]}" ssh "${FLEET_SSH[@]}" -n "$FLEET_HOST" \
    "unit=fleet-$FLEET_ID.service; systemctl --user stop \$unit 2>/dev/null || test \"\$(systemctl --user show -p ActiveState --value \$unit)\" = inactive"
}

# Recompute the deadline before each sequential step. The user manager does
# not inherit the login shell's NVM path on ao.
fleet_command() {
  local remaining=$((FLEET_END - $(date +%s) - 60)) tasks=768
  (( remaining > 0 )) || { echo false; return; }
  # WEB_COUNT stays set during the Lisa handoff, so check the host too.
  if (( ${WEB_COUNT:-0} )) && [[ $FLEET_HOST == ao ]]; then tasks=1536; fi
  printf 'systemd-run --user --pipe --wait --collect --quiet --expand-environment=no --unit=fleet-%s.service -p RuntimeMaxSec=%s -p TimeoutStopSec=10 -p KillMode=control-group -p CPUQuota=%s%% -p MemoryMax=%sM -p MemorySwapMax=0 -p TasksMax=%s -p Nice=10 --same-dir ' \
    "$FLEET_ID" "$remaining" "$((100 * FLEET_CPU))" "$FLEET_MIB" "$tasks"
  if [[ ${1:-} != detached ]]; then printf '%s' '--setenv=PATH="$PATH" '; fi
}

# Persist the service counters before systemd collects its cgroup.
fleet_metrics() {
  local cg key name value
  cg=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
  printf 'host=%s arch=%s' "$(hostname -s)" "$(uname -m)"
  for key in memory.max memory.swap.max memory.peak memory.swap.peak pids.max pids.peak; do
    printf ' %s=%s' "$key" "$(cat "$cg/$key")"
  done
  for key in memory.events pids.events; do
    while read -r name value; do printf ' %s.%s=%s' "$key" "$name" "$value"; done <"$cg/$key"
  done
  echo
}
