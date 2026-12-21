#!/usr/bin/env bash
# Legacy read-only comparison for bare production repositories.
#   scripts/update-ctc-workers.sh <commit> --dry-run [--host <ssh name>]...
# Use npm run deploy:workers for fenced, per-target releases.
set -euo pipefail

usage() {
  sed -n '2,3p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

commit=""
dry_run=0
hosts=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --dry-run) dry_run=1; shift ;;
    --host) [[ $# -ge 2 ]] || usage; hosts+=("$2"); shift 2 ;;
    -h|--help) usage ;;
    -*) echo "Unknown option: $1" >&2; usage ;;
    *) [[ -z $commit ]] || usage; commit=$1; shift ;;
  esac
done
[[ -n $commit ]] || usage
if [[ $dry_run != 1 ]]; then
  echo "Use npm run deploy:workers -- --target lisa|wsl --revision <commit> --apply" >&2
  exit 2
fi
if [[ ${#hosts[@]} -eq 0 ]]; then
  read -r -a hosts <<<"${SONDER_CTC_HOSTS:-192.168.1.119 lisa}"
fi

# The repository by its git directory, not its work tree: the production directory is a bare repository
# (core.bare=true), where --show-toplevel fails with "must be run in a work tree" (deploy-prod.sh's layout). Everything
# below reads commits only (rev-parse, archive, cat-file, diff of two commits), which a bare repository answers.
git_dir=$(git -C "$(dirname "$0")" rev-parse --absolute-git-dir)
repo_git() { git --git-dir="$git_dir" "$@"; }
revision=$(repo_git rev-parse --verify "$commit^{commit}")
ssh_cmd=${SONDER_CTC_SSH:-ssh}

for host in "${hosts[@]}"; do
  echo "== $host"
  current=$($ssh_cmd "$host" 'curl -s -m 5 http://127.0.0.1:3012/health' | node -e '
    let text = ""; process.stdin.on("data", (c) => (text += c)); process.stdin.on("end", () => {
      try { console.log(JSON.parse(text).revision ?? "unknown"); } catch { console.log("no answer"); }
    });')
  if [[ $current == "$revision" ]]; then
    echo "already at ${revision:0:7}"
    continue
  fi
  # A commit that leaves worker/ as it is needs no copy and no restart; the host keeps reporting its older commit.
  if [[ $current =~ ^[0-9a-f]{40}$ ]] && repo_git cat-file -e "$current^{commit}" 2>/dev/null &&
    repo_git diff --quiet "$current" "$revision" -- worker; then
    echo "runs ${current:0:7}: worker/ is the same at ${revision:0:7}"
    continue
  fi
  echo "runs ${current:0:12}, wants ${revision:0:7}"
  echo "dry run: worker code differs"
done
