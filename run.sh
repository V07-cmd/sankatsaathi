#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

echo "Fetching latest branches..."
git fetch origin --prune >/dev/null 2>&1 || true

# Unique branches, hiding HEAD, origin, and exact "parivx"
mapfile -t branches < <(
  git for-each-ref --format='%(refname:short)' refs/heads refs/remotes/origin \
    | sed 's|^origin/||' \
    | grep -vxE 'origin|HEAD|parivx' \
    | sort -u
)

echo
for i in "${!branches[@]}"; do
  echo "  $((i + 1))) ${branches[$i]}"
done
echo

read -r -p "Pick a branch (1-${#branches[@]}): " pick
selected="${branches[$((pick - 1))]:-}"
[[ -z "$selected" ]] && { echo "Invalid choice."; exit 1; }

# Stop if there are uncommitted changes
if [[ -n "$(git status --porcelain)" ]]; then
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

[[ -d node_modules ]] || npm install
echo "Running on http://localhost:3000"
exec npm start
