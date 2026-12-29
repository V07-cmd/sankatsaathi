'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const ALLOWED_VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi']);

function getScansDir() {
  if (process.env.SCANS_DIR) return path.resolve(process.env.SCANS_DIR);
  return process.env.VERCEL
    ? path.join('/tmp', 'sankatsaathi', 'storage', 'scans')
    : path.join(__dirname, '..', 'storage', 'scans');
}

const REFERENCE_OBJECTS_MM = Object.freeze({
  coin_10rs: { label: '₹10 Coin', width_mm: 27.0 },
  credit_card: { label: 'ID / Credit Card', width_mm: 85.6 },
  a4_sheet: { label: 'A4 Sheet (short edge)', width_mm: 210.0 },
  brick_std: { label: 'Standard Indian Brick', width_mm: 228.0 }
});

let cachedColmapAvailable = null;
function hasColmap() {
  if (cachedColmapAvailable !== null) return cachedColmapAvailable;
  try {
    execSync('which colmap', { stdio: 'ignore' });
    cachedColmapAvailable = true;
  } catch {
    cachedColmapAvailable = false;
  }
  return cachedColmapAvailable;
}

/**
 * Compute metric volume, depth & footprint area from a 3D point cloud [[x,y,z], ...].
 * Uses z-axis height relative to the surrounding ground plane (90th percentile for potholes / 10th for piles).
 */
function analyzePointCloud(points, { kind = 'pothole', scaleFactor = 1.0 } = {}) {
  if (!Array.isArray(points) || points.length < 4 || points.length > 50000) return null;
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0 || scaleFactor > 100) return null;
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

  const gridN = Math.max(2, Math.min(8, Math.floor(Math.sqrt(scaled.length))));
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

  // Weight average cell depth across occupied coverage (or grid cells proportionally without silent undercount)
  const occupiedArea = footprintM2;
  const cellArea = occupiedArea / Math.max(1, cellBuckets.size);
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

function compareScans(beforeScan, afterScan) {
  if (beforeScan.stage !== 'before' || afterScan.stage !== 'after') {
    const err = new Error('Comparison requires a stage="before" scan and a stage="after" scan.');
    err.statusCode = 400;
    throw err;
  }
  if (beforeScan.kind !== afterScan.kind) {
    const err = new Error(`Cannot compare mismatched scan kinds ("${beforeScan.kind}" vs "${afterScan.kind}").`);
    err.statusCode = 400;
    throw err;
  }
  if (Math.abs((Number(beforeScan.scale_factor) || 1) - (Number(afterScan.scale_factor) || 1)) > 0.05) {
    const err = new Error('Before and after scans must use matching scale_factor calibration.');
    err.statusCode = 400;
    throw err;
  }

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
    client_supplied_mesh: Boolean(beforeScan.client_supplied_mesh || afterScan.client_supplied_mesh),
    reason: repaired
      ? `3D volume dropped by ${volReductionPct}% and depth dropped by ${depthReductionPct}%.`
      : `Insufficient 3D shape change (volume -${volReductionPct}%, depth -${depthReductionPct}%). Needs human inspection.`
  };
}

function hasVideoContainerHint(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // MP4/MOV: ftyp box at offset 4; WebM/MKV: EBML header 1A 45 DF A3; AVI: RIFF....AVI
  const box4 = buf.subarray(4, 8).toString('ascii');
  if (box4 === 'ftyp' || box4 === 'moov' || box4 === 'mdat') return true;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'AVI ') return true;
  return false;
}

function saveScanVideo(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) return null;
  if (file.buffer.length > MAX_VIDEO_BYTES) {
    const err = new Error('Scan video exceeds 25 MB limit.');
    err.statusCode = 413;
    throw err;
  }
  const rawExt = String(file.originalname || 'scan.mp4').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!ALLOWED_VIDEO_EXTS.has(rawExt)) {
    const err = new Error(`Unsupported scan video format ".${rawExt}". Allowed: ${[...ALLOWED_VIDEO_EXTS].join(', ')}.`);
    err.statusCode = 415;
    throw err;
  }
  if (!hasVideoContainerHint(file.buffer) && process.env.ALLOW_SYNTHETIC_TEST_VIDEO !== '1') {
    const err = new Error('Uploaded file does not appear to be a valid MP4/MOV/WebM/MKV/AVI video container.');
    err.statusCode = 415;
    throw err;
  }
  const dir = getScansDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = `${crypto.randomUUID()}.${rawExt}`;
  const fullPath = path.join(dir, filename);
  const tmpPath = `${fullPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, file.buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, fullPath);
  } catch (err) {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return {
    storage_path: filename,
    size_bytes: file.buffer.length,
    sha256_hash: crypto.createHash('sha256').update(file.buffer).digest('hex')
  };
}

module.exports = {
  getScansDir,
  MAX_VIDEO_BYTES,
  REFERENCE_OBJECTS_MM,
  hasColmap,
  analyzePointCloud,
  compareScans,
  saveScanVideo
};
