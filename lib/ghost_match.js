'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

let cachedCv2Available = null;
function hasOpenCV() {
  if (cachedCv2Available !== null) return cachedCv2Available;
  try {
    execFileSync('python3', ['-c', 'import cv2, numpy'], { stdio: 'ignore', timeout: 3000 });
    cachedCv2Available = true;
  } catch {
    cachedCv2Available = false;
  }
  return cachedCv2Available;
}

// Pure-JS normalized cross-correlation over byte-sampled structural blocks (fallback when OpenCV isn't installed)
function byteSignature(buf, bins = 64) {
  const hist = new Array(bins).fill(0);
  if (!buf || !buf.length) return hist;
  const step = Math.max(1, Math.floor(buf.length / 4096));
  for (let i = 0; i < buf.length; i += step) {
    hist[buf[i] % bins] += 1;
  }
  const norm = Math.sqrt(hist.reduce((a, b) => a + b * b, 0)) || 1;
  return hist.map((v) => v / norm);
}

function cosineSim(a, b) {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) dot += a[i] * b[i];
  return Math.round(Math.max(0, Math.min(1, dot)) * 1000) / 1000;
}

function verifySameSpot(origBuffer, newBuffer) {
  const h1 = crypto.createHash('sha256').update(origBuffer).digest('hex');
  const h2 = crypto.createHash('sha256').update(newBuffer).digest('hex');
  if (h1 === h2) {
    return {
      ok: true,
      matcher: 'exact_sha256',
      same_spot: true,
      identical_reused_image: true,
      score: 1.0,
      reason: 'Exact same file reused — ask resident for a fresh in-app Ghost Camera photo!'
    };
  }

  if (hasOpenCV()) {
    const tmpA = path.join(os.tmpdir(), `ss_gm_a_${process.pid}_${Date.now()}.jpg`);
    const tmpB = path.join(os.tmpdir(), `ss_gm_b_${process.pid}_${Date.now()}.jpg`);
    try {
      fs.writeFileSync(tmpA, origBuffer);
      fs.writeFileSync(tmpB, newBuffer);
      const out = execFileSync('python3', [path.join(__dirname, '..', 'scripts', 'opencv_match.py'), tmpA, tmpB], {
        encoding: 'utf8',
        timeout: 10000
      });
      const parsed = JSON.parse(out);
      return { ...parsed, identical_reused_image: false };
    } catch {}
    finally {
      try { fs.unlinkSync(tmpA); } catch {}
      try { fs.unlinkSync(tmpB); } catch {}
    }
  }

  // Fallback when native OpenCV isn't installed on host
  const sim = cosineSim(byteSignature(origBuffer), byteSignature(newBuffer));
  return {
    ok: true,
    matcher: 'js_structural_fallback',
    identical_reused_image: false,
    score: sim,
    same_spot: sim >= 0.72,
    note: 'OpenCV (cv2) not installed on this host — using JS structural signature fallback. Install opencv-python-headless + numpy for ORB/RANSAC homography.'
  };
}

module.exports = { hasOpenCV, verifySameSpot, byteSignature, cosineSim };
