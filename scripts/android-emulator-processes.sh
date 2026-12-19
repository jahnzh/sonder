#!/usr/bin/env bash
# Count Android emulators on the host, including both supported AVD launch forms.
set -euo pipefail
ps -eo args | awk '
  {
    executable = $1
    sub(/^.*\//, "", executable)
    if (executable !~ /^(emulator(-headless)?|qemu-system[^/]*)$/) next
    for (i = 2; i <= NF; i++) {
      if ($i == "-avd" || $i ~ /^-avd=/ || $i ~ /^@[^[:space:]]+$/) {
        count++
        break
      }
    }
  }
  END { print count+0 }
'
