'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const SCANS_DIR = path.join(__dirname, '..', 'storage', 'scans');
const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB

// Known physical reference objects for metric scale calibration (mm)
const REFERENCE_OBJECTS_MM = Object.freeze({
  coin_10rs: { label: '₹10 Coin', width_mm: 27.0 },
  credit_card: { label: 'ID / Credit Card', width_mm: 85.6 },
  a4_sheet: { label: 'A4 Sheet (short edge)', width_mm: 210.0 },
  brick_std: { label: 'Standard Indian Brick', width_mm: 228.0 }
});

function hasColmap() {
  try {
    execSync('which colmap', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compute real metric volume, depth & footprint area from a 3D point cloud [[x,y,z], ...].
 * Uses z-axis height relative to the surrounding ground plane (85th percentile for potholes / 15th for piles).
 */
function analyzePointCloud(points, { kind = 'pothole', scaleFactor = 1.0 } = {}) {
  if (!Array.isArray(points) || points.length < 4) return null;
  const scaled = points
    .filter((p) => Array.isArray(p) && p.length >= 3 && p.every((n) => Number.isFinite(Number(n))))
    .map(([x, y, z]) => [Number(x) * scaleFactor, Number(y) * scaleFactor, Number(z) * scaleFactor]);
  if (scaled.length < 4) return null;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const zs = [];
  for (const [x, y, z] of scaled) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    zs.push(z);
  }
  zs.sort((a, b) => a - b);

  const widthM = Math.max(0.01, maxX - minX);
  const lengthM = Math.max(0.01, maxY - minY);
  const footprintM2 = widthM * lengthM;

  const isPile = kind === 'garbage_pile';
  const refZ = isPile
    ? zs[Math.floor(zs.length * 0.1)]
    : zs[Math.floor(zs.length * 0.9)];

  // Grid cell height integration for accurate volume estimation
  const gridN = Math.max(2, Math.min(8, Math.floor(Math.sqrt(scaled.length))));
  const cellArea = footprintM2 / (gridN * gridN);
  const cellBuckets = new Map();
  let maxDepthM = 0;

  for (const [x, y, z] of scaled) {
    const gx = Math.min(gridN - 1, Math.floor(((x - minX) / widthM) * gridN));
    const gy = Math.min(gridN - 1, Math.floor(((y - minY) / lengthM) * gridN));
    const depth = isPile ? Math.max(0, z - refZ) : Math.max(0, refZ - z);
    if (depth > maxDepthM) maxDepthM = depth;
    const key = `${gx},${gy}`;
    if (!cellBuckets.has(key)) cellBuckets.set(key, []);
    cellBuckets.get(key).push(depth);
  }

  let volumeM3 = 0;
  for (const vals of cellBuckets.values()) {
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    volumeM3 += avg * cellArea;
  }

  return {
    point_count: scaled.length,
    width_cm: Math.round(widthM * 1000) / 10,
    length_cm: Math.round(lengthM * 1000) / 10,
    footprint_m2: Math.round(footprintM2 * 1000) / 1000,
    max_depth_or_height_cm: Math.round(maxDepthM * 1000) / 10,
    volume_m3: Math.round(volumeM3 * 10000) / 10000,
    volume_liters: Math.round(volumeM3 * 10000) / 10
  };
}

/**
 * Compare a before-repair scan vs after-repair scan.
 * Requires >= 70% volume/depth reduction to confirm genuine structural repair.
 */
function compareScans(beforeScan, afterScan) {
  const bVol = Number(beforeScan?.metrics?.volume_liters) || 0;
  const aVol = Number(afterScan?.metrics?.volume_liters) || 0;
  const bDepth = Number(beforeScan?.metrics?.max_depth_or_height_cm) || 0;
  const aDepth = Number(afterScan?.metrics?.max_depth_or_height_cm) || 0;

  const volReductionPct = bVol > 0 ? Math.round(((bVol - aVol) / bVol) * 1000) / 10 : 0;
  const depthReductionPct = bDepth > 0 ? Math.round(((bDepth - aDepth) / bDepth) * 1000) / 10 : 0;
  const repaired = volReductionPct >= 70 && depthReductionPct >= 65;

  return {
    before_scan_id: beforeScan.id,
    after_scan_id: afterScan.id,
    before_volume_liters: bVol,
    after_volume_liters: aVol,
    volume_reduction_pct: volReductionPct,
    before_depth_cm: bDepth,
    after_depth_cm: aDepth,
    depth_reduction_pct: depthReductionPct,
    verdict: repaired ? 'repair_shape_confirmed' : 'repair_incomplete_or_suspicious',
    fake_repair_flag: !repaired,
    reason: repaired
      ? `3D volume dropped by ${volReductionPct}% and depth dropped by ${depthReductionPct}%.`
      : `Insufficient 3D shape change (volume -${volReductionPct}%, depth -${depthReductionPct}%). Needs human inspection.`
  };
}

function saveScanVideo(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) return null;
  if (file.buffer.length > MAX_VIDEO_BYTES) {
    const err = new Error('Scan video exceeds 25 MB limit.');
    err.statusCode = 413;
    throw err;
  }
  fs.mkdirSync(SCANS_DIR, { recursive: true });
  const ext = String(file.originalname || 'scan.mp4').split('.').pop().replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'mp4';
  const filename = `${crypto.randomUUID()}.${ext}`;
  const fullPath = path.join(SCANS_DIR, filename);
  fs.writeFileSync(fullPath, file.buffer);
  return {
    storage_path: filename,
    size_bytes: file.buffer.length,
    sha256_hash: crypto.createHash('sha256').update(file.buffer).digest('hex')
  };
}

module.exports = {
  SCANS_DIR,
  MAX_VIDEO_BYTES,
  REFERENCE_OBJECTS_MM,
  hasColmap,
  analyzePointCloud,
  compareScans,
  saveScanVideo
};
