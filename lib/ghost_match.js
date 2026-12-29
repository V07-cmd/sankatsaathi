'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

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

/**
 * Verify whether two photos capture the same physical spot.
 * 1) Exact SHA-256 reuse check always runs.
 * 2) When OpenCV (cv2 + numpy) is installed, runs ORB + BFMatcher + RANSAC homography.
 * 3) When OpenCV is NOT installed or errors out, returns honest `matcher_unavailable` (same_spot: null)
 *    instead of a misleading compressed-byte histogram that false-matches unrelated images!
 */
async function verifySameSpot(origBuffer, newBuffer) {
  const h1 = crypto.createHash('sha256').update(origBuffer).digest('hex');
  const h2 = crypto.createHash('sha256').update(newBuffer).digest('hex');
  if (h1 === h2) {
    return {
      ok: true,
      matcher: 'exact_sha256',
      same_spot: true,
      identical_reused_image: true,
      needs_human_review: true,
      score: 1.0,
      reason: 'Exact same file reused — ask resident for a fresh in-app Ghost Camera photo!'
    };
  }

  if (hasOpenCV()) {
    const id = crypto.randomUUID();
    const tmpA = path.join(os.tmpdir(), `ss_gm_a_${id}.img`);
    const tmpB = path.join(os.tmpdir(), `ss_gm_b_${id}.img`);
    try {
      await fs.promises.writeFile(tmpA, origBuffer);
      await fs.promises.writeFile(tmpB, newBuffer);
      const { stdout } = await execFileAsync(
        'python3',
        [path.join(__dirname, '..', 'scripts', 'opencv_match.py'), tmpA, tmpB],
        { encoding: 'utf8', timeout: 10000 }
      );
      const parsed = JSON.parse(stdout);
      if (parsed?.ok) {
        return { ...parsed, identical_reused_image: false, needs_human_review: !parsed.same_spot };
      }
    } catch (err) {
      console.warn(`[ghost_match] OpenCV matcher error: ${err.message}`);
    } finally {
      fs.promises.unlink(tmpA).catch(() => {});
      fs.promises.unlink(tmpB).catch(() => {});
    }
  }

  return {
    ok: true,
    matcher: 'matcher_unavailable',
    identical_reused_image: false,
    same_spot: null,
    needs_human_review: true,
    score: null,
    note: 'OpenCV (cv2 + numpy) is not installed on this host — cannot confirm background geometry automatically. Marked for human review.'
  };
}

module.exports = { hasOpenCV, verifySameSpot };
