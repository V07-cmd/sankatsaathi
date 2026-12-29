#!/usr/bin/env bash
# GPU COLMAP photogrammetry pipeline for 3D pothole/garbage scan reconstruction.
# Requires: ffmpeg, colmap (CUDA optional; falls back to CPU extraction when --cpu passed), reference object in frame.
set -euo pipefail

VIDEO_PATH="${1:-}"
WORK_DIR="${2:-./storage/colmap_job}"
CPU_MODE="${3:-}"
if [[ -z "$VIDEO_PATH" || ! -f "$VIDEO_PATH" ]]; then
  echo "Usage: ./scripts/colmap_scan.sh <input_video.mp4> [work_dir] [--cpu]"
  exit 1
fi

command -v ffmpeg >/dev/null || { echo "[ERROR] ffmpeg required"; exit 1; }
command -v colmap >/dev/null || { echo "[ERROR] colmap required (https://colmap.github.io)"; exit 1; }

# Prevent mixing stale frames/database across runs
rm -rf "$WORK_DIR/frames" "$WORK_DIR/sparse" "$WORK_DIR/dense" "$WORK_DIR/db.sqlite"
mkdir -p "$WORK_DIR/frames" "$WORK_DIR/sparse" "$WORK_DIR/dense"
ffmpeg -y -i "$VIDEO_PATH" -vf "fps=3" -q:v 2 "$WORK_DIR/frames/frame_%04d.jpg"

USE_GPU=1
[[ "$CPU_MODE" == "--cpu" ]] && USE_GPU=0

colmap feature_extractor --database_path "$WORK_DIR/db.sqlite" --image_path "$WORK_DIR/frames" --SiftExtraction.use_gpu "$USE_GPU"
colmap sequential_matcher --database_path "$WORK_DIR/db.sqlite" --SiftMatching.use_gpu "$USE_GPU"
colmap mapper --database_path "$WORK_DIR/db.sqlite" --image_path "$WORK_DIR/frames" --output_path "$WORK_DIR/sparse"

if [[ ! -d "$WORK_DIR/sparse/0" ]]; then
  echo "[ERROR] COLMAP failed to reconstruct a sparse model (need more overlap/texture in video)." >&2
  exit 2
fi

colmap image_undistorter --image_path "$WORK_DIR/frames" --input_path "$WORK_DIR/sparse/0" --output_path "$WORK_DIR/dense" --output_type COLMAP
colmap patch_match_stereo --workspace_path "$WORK_DIR/dense" --workspace_format COLMAP
colmap stereo_fusion --workspace_path "$WORK_DIR/dense" --workspace_format COLMAP --input_type geometric --output_path "$WORK_DIR/dense/fused.ply"

echo "[OK] Dense point cloud saved to $WORK_DIR/dense/fused.ply"
echo "Note: Calibrate metric scale using a known reference object in frame (e.g., ₹10 coin = 27mm, A4 edge = 210mm)."
