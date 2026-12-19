#!/usr/bin/env bash
# Build a committed Android release on lisa and sign it on this machine. See docs/ANDROID_RELEASE.md.
# Usage: scripts/build-android-release.sh [--install] [<commit>]  (default: HEAD, or fetched main with --install)
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
# Bound the whole run, including cleanup, well inside the two-hour lisa lease.
exec timeout --signal=TERM --kill-after=120s 90m bash "$ROOT/scripts/android-release-main.sh" "$@"
