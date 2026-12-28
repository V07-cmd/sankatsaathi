#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
BACKUP_DIR="${BACKUP_DIR:-./backups}"
STAMP="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"

# 1. Local store + private photos archive
TAR_FILE="$BACKUP_DIR/sankatsaathi_data_${STAMP}.tar.gz"
TARGETS=()
[[ -d data ]] && TARGETS+=("data")
[[ -d storage/private_photos ]] && TARGETS+=("storage/private_photos")

if [[ ${#TARGETS[@]} -gt 0 ]]; then
  tar -czf "$TAR_FILE" "${TARGETS[@]}"
  echo "[OK] Created $TAR_FILE"
else
  echo "[SKIP] No local data/ or storage/private_photos/ directories yet."
fi

# 2. Optional Postgres backup when SUPABASE_DB_URL is set
if [[ -n "${SUPABASE_DB_URL:-}" ]]; then
  if command -v pg_dump >/dev/null 2>&1; then
    PG_FILE="$BACKUP_DIR/supabase_${STAMP}.sql.gz"
    pg_dump "$SUPABASE_DB_URL" | gzip > "$PG_FILE"
    echo "[OK] Created $PG_FILE"
  else
    echo "[WARN] SUPABASE_DB_URL is set, but pg_dump is not installed."
  fi
fi

# Keep only the 14 most recent archives per prefix
ls -1t "$BACKUP_DIR"/sankatsaathi_data_*.tar.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
ls -1t "$BACKUP_DIR"/supabase_*.sql.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
