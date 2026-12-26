#!/usr/bin/env bash
# SankatSaathi Intro Media Sourcing & Processing Pipeline (bash)
# Produces:
#   public/media/civic_montage.mp4   (1280x720, silent, dark vignette + 35mm grain, faststart)
#   public/media/justice_montage.mp4 (1280x720, silent, dark vignette + 35mm grain, faststart)
#   public/media/theme.mp3           (loudnorm normalized background score)
#   public/media/aparichit_ref.wav   (optional trimmed 12s consented voice reference)
#
# Env / args:
#   CIVIC_SOURCES="url_or_path1,url_or_path2" \
#   JUSTICE_SOURCES="url_or_path1,url_or_path2" \
#   THEME_SOURCE="url_or_path" \
#   VOICE_REF_SOURCE="path_to_consented_voice" \
#   CLIP_SECONDS=4 ./scripts/build_intro_media.sh

set -euo pipefail

require_tool() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: Missing required tool '$1'. $2" >&2
    exit 1
  fi
}

require_tool yt-dlp "Install via: pip install yt-dlp  (or brew install yt-dlp)"
require_tool ffmpeg "Install via: brew install ffmpeg  (or apt install ffmpeg)"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MEDIA_DIR="$REPO_ROOT/public/media"
TMP_DIR="$MEDIA_DIR/_tmp"
CLIP_SECONDS="${CLIP_SECONDS:-4}"

mkdir -p "$MEDIA_DIR" "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

VFILTER="scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,eq=contrast=1.18:brightness=-0.06:saturation=0.75,vignette=PI/4,noise=alls=14:allf=t+u,fps=24,format=yuv420p"

resolve_source() {
  local src="$1"
  local base="$2"
  if [[ "$src" =~ ^https?:// ]]; then
    echo "[yt-dlp] Downloading $src ..." >&2
    yt-dlp -f "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/best" --no-playlist -o "$TMP_DIR/${base}.%(ext)s" "$src"
    ls "$TMP_DIR/${base}".* | head -n 1
  else
    if [[ ! -f "$src" ]]; then
      echo "Error: Local source not found: $src" >&2
      exit 1
    fi
    echo "$src"
  fi
}

build_montage() {
  local csv="$1"
  local prefix="$2"
  local out_file="$3"
  if [[ -z "$csv" ]]; then
    echo "[skip] No sources for $out_file"
    return
  fi

  local concat_txt="$TMP_DIR/${prefix}_concat.txt"
  : > "$concat_txt"
  IFS=',' read -ra list <<< "$csv"
  local idx=0
  for src in "${list[@]}"; do
    src="$(echo "$src" | xargs)"
    [[ -z "$src" ]] && continue
    idx=$((idx + 1))
    local raw seg
    raw="$(resolve_source "$src" "${prefix}_raw_${idx}")"
    seg="$TMP_DIR/${prefix}_seg_${idx}.mp4"
    echo "[ffmpeg] Cutting ${CLIP_SECONDS}s grain/vignette segment $idx -> $seg"
    ffmpeg -y -ss 0 -t "$CLIP_SECONDS" -i "$raw" -an -vf "$VFILTER" -c:v libx264 -preset fast -crf 26 -movflags +faststart "$seg"
    echo "file '$seg'" >> "$concat_txt"
  done

  ffmpeg -y -f concat -safe 0 -i "$concat_txt" -c:v libx264 -preset fast -crf 26 -an -movflags +faststart "$MEDIA_DIR/$out_file"
  echo "[done] $MEDIA_DIR/$out_file"
}

build_montage "${CIVIC_SOURCES:-}" "civic" "civic_montage.mp4"
build_montage "${JUSTICE_SOURCES:-}" "justice" "justice_montage.mp4"

if [[ -n "${THEME_SOURCE:-}" ]]; then
  raw_theme="$(resolve_source "$THEME_SOURCE" "theme_raw")"
  ffmpeg -y -i "$raw_theme" -vn -af "loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=1.2" -c:a libmp3lame -b:a 192k "$MEDIA_DIR/theme.mp3"
  echo "[done] $MEDIA_DIR/theme.mp3"
fi

if [[ -n "${VOICE_REF_SOURCE:-}" ]]; then
  raw_voice="$(resolve_source "$VOICE_REF_SOURCE" "voice_ref_raw")"
  ffmpeg -y -ss 0 -t 12 -i "$raw_voice" -vn -ac 1 -ar 24000 -af "loudnorm" "$MEDIA_DIR/aparichit_ref.wav"
  echo "[done] $MEDIA_DIR/aparichit_ref.wav"
fi
