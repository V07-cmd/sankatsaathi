#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

echo
echo "Fetching all branches from origin..."
if ! git fetch origin "+refs/heads/*:refs/remotes/origin/*" --prune; then
  echo "[WARN] Fetch failed. Showing locally cached branches."
fi

# Collect unique branches (hide origin, HEAD, and exact "parivx")
branches=()
while IFS= read -r name; do
  [[ -n "$name" ]] && branches+=("$name")
done < <(
  git for-each-ref --format='%(refname:short)' refs/heads refs/remotes/origin \
    | sed 's|^origin/||' \
    | grep -vxE 'origin|HEAD|parivx' \
    | sort -u
)

if [[ ${#branches[@]} -eq 0 ]]; then
  echo "[ERROR] No branches found."
  exit 1
fi

echo
echo "Available branches:"
for i in "${!branches[@]}"; do
  echo "  $((i + 1))) ${branches[$i]}"
done
echo

read -r -p "Pick a branch (1-${#branches[@]}): " pick
if ! [[ "$pick" =~ ^[0-9]+$ ]] || (( 10#$pick < 1 || 10#$pick > ${#branches[@]} )); then
  echo "Invalid choice."
  exit 1
fi
selected="${branches[$((10#$pick - 1))]}"

# Stop if there are uncommitted changes
if [[ -n "$(git status --porcelain)" ]]; then
  echo
  echo "You have uncommitted changes. Please commit or stash them first."
  git status -s
  exit 1
fi

PREV_LOCK=""
[[ -f package-lock.json ]] && PREV_LOCK="$(cksum package-lock.json | awk '{print $1":"$2}')"

# Switch branch (local if present, otherwise track from origin) and fast-forward if tracking
if git show-ref --verify --quiet "refs/heads/$selected"; then
  git checkout "$selected"
  if git rev-parse --abbrev-ref --symbolic-full-name "@{u}" >/dev/null 2>&1; then
    git merge --ff-only "@{u}" || echo "[WARN] Could not fast-forward $selected; running local version."
  fi
else
  git checkout --track "origin/$selected"
fi

# Ensure npm is on PATH (nvm.sh isn't set -eu clean)
if ! command -v npm >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then
    set +euo pipefail
    # shellcheck disable=SC1091
    source "$NVM_DIR/nvm.sh"
    set -euo pipefail
  fi
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] npm not found. Please install Node.js (https://nodejs.org) first."
  exit 1
fi

CUR_LOCK=""
[[ -f package-lock.json ]] && CUR_LOCK="$(cksum package-lock.json | awk '{print $1":"$2}')"
if [[ ! -d node_modules || "$PREV_LOCK" != "$CUR_LOCK" ]]; then
  npm install
fi

APP_PORT="${PORT:-3000}"
echo
echo "Running on http://localhost:${APP_PORT}"
exec npm start
