#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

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
if ! [[ "$pick" =~ ^[0-9]+$ ]] || (( pick < 1 || pick > ${#branches[@]} )); then
  echo "Invalid choice."
  exit 1
fi
selected="${branches[$((pick - 1))]}"

# Stop if there are uncommitted changes
if [[ -n "$(git status --porcelain)" ]]; then
  echo
  echo "You have uncommitted changes. Please commit or stash them first."
  git status -s
  exit 1
fi

# Switch branch (local if present, otherwise track from origin)
if git show-ref --verify --quiet "refs/heads/$selected"; then
  git checkout "$selected"
else
  git checkout --track "origin/$selected"
fi

# Ensure npm is on PATH (loads nvm when launched from a GUI/non-login shell)
if ! command -v npm >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  [[ -s "$NVM_DIR/nvm.sh" ]] && source "$NVM_DIR/nvm.sh"
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "[ERROR] npm not found. Please install Node.js (https://nodejs.org) first."
  exit 1
fi

[[ -d node_modules ]] || npm install
echo
echo "Running on http://localhost:3000"
exec npm start
