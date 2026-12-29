#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(dirname -- "$0")/.."

# Optional safe .env loading (only key=value lines, skips comments; never overwrites exported env)
if [[ -f .env ]]; then
  while IFS='=' read -r k v || [[ -n "$k" ]]; do
    [[ -z "$k" || "$k" =~ ^[[:space:]]*# ]] && continue
    k="$(echo "$k" | tr -d '[:space:]')"
    [[ "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    v="${v%\"}" ; v="${v#\"}" ; v="${v%\'}" ; v="${v#\'}"
    if [[ -z "${!k+x}" ]]; then
      export "$k=$v"
    fi
  done < .env
fi

BACKUP_DIR="${BACKUP_DIR:-./backups}"
STAMP="$(date -u +%Y%m%d_%H%M%S)_$$"
mkdir -p "$BACKUP_DIR"

TMP_TAR=""
TMP_PG=""
cleanup() {
  local rc=$?
  [[ -n "$TMP_TAR" && -f "$TMP_TAR" ]] && rm -f "$TMP_TAR" || true
  [[ -n "$TMP_PG" && -f "$TMP_PG" ]] && rm -f "$TMP_PG" || true
  return "$rc"
}
trap cleanup EXIT

# 1. Local store + private photos + pending voice archive (excluding temp files)
TAR_FILE="$BACKUP_DIR/sankatsaathi_data_${STAMP}.tar.gz"
TARGETS=()
[[ -d data ]] && TARGETS+=("data")
[[ -d storage/private_photos ]] && TARGETS+=("storage/private_photos")
[[ -d storage/pending_voice ]] && TARGETS+=("storage/pending_voice")

if [[ ${#TARGETS[@]} -gt 0 ]]; then
  TMP_TAR="$(mktemp "$BACKUP_DIR/.tmp_data.XXXXXX.tar.gz")"
  tar --exclude='*.tmp' -czf "$TMP_TAR" "${TARGETS[@]}"
  mv -f "$TMP_TAR" "$TAR_FILE"
  TMP_TAR=""
  echo "[OK] Created $TAR_FILE"
else
  echo "[SKIP] No local data/ or storage/ directories yet."
fi

# 2. Optional Postgres backup when SUPABASE_DB_URL is set (via PGCONNECT env/stdin, not CLI argv)
if [[ -n "${SUPABASE_DB_URL:-}" ]]; then
  if ! command -v pg_dump >/dev/null 2>&1; then
    echo "[ERROR] SUPABASE_DB_URL is set, but pg_dump is not installed." >&2
    exit 1
  fi
  PG_FILE="$BACKUP_DIR/supabase_${STAMP}.sql.gz"
  TMP_PG="$(mktemp "$BACKUP_DIR/.tmp_pg.XXXXXX.sql.gz")"
  # Export connection URI in PG* or pass via env-safe subshell where pg_dump reads dbname from env
  if PG_CONN="$SUPABASE_DB_URL" bash -c 'pg_dump --dbname="$PG_CONN" | gzip > "$1"' _ "$TMP_PG"; then
    mv -f "$TMP_PG" "$PG_FILE"
    TMP_PG=""
    echo "[OK] Created $PG_FILE"
  else
    echo "[ERROR] pg_dump failed." >&2
    exit 1
  fi
fi

# Keep only the 14 most recent archives per prefix (POSIX/macOS safe, handles spaces, never errors on empty)
rotate_prefix() {
  local prefix="$1"
  local suffix="$2"
  shopt -s nullglob
  local files=("$BACKUP_DIR"/${prefix}*${suffix})
  shopt -u nullglob
  (( ${#files[@]} <= 14 )) && return 0
  # Filenames contain UTC YYYYMMDD_HHMMSS stamps, so reverse lexical sort puts newest first
  local sorted=()
  while IFS= read -r line; do
    sorted+=("$line")
  done < <(printf '%s\n' "${files[@]}" | sort -r)
  for (( i = 14; i < ${#sorted[@]}; i++ )); do
    rm -f -- "${sorted[$i]}"
  done
}

rotate_prefix "sankatsaathi_data_" ".tar.gz"
rotate_prefix "supabase_" ".sql.gz"
