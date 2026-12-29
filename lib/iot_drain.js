'use strict';

const crypto = require('crypto');

const WINDOW_SIZE = 5;
const SPIKE_THRESHOLD_CM = 35;
const WARN_THRESHOLD_PCT = 80;
const CONSECUTIVE_REQUIRED = 3;
const DEFAULT_SILENT_TIMEOUT_MS = Number(process.env.SILENT_SENSOR_TIMEOUT_MS) || 15 * 60 * 1000;

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function processSensorReading(sensor, rawLevelCm, drainDepthCm, nowIso) {
  if (rawLevelCm === null || rawLevelCm === undefined || rawLevelCm === '' || typeof rawLevelCm === 'boolean') {
    const err = new Error('water_level_cm must be a valid finite number.');
    err.statusCode = 400;
    throw err;
  }
  const rawDepth = drainDepthCm !== undefined ? drainDepthCm : (sensor.drain_depth_cm ?? 150);
  if (rawDepth === null || rawDepth === '' || typeof rawDepth === 'boolean') {
    const err = new Error('drain_depth_cm must be a valid positive number.');
    err.statusCode = 400;
    throw err;
  }
  const depth = Number(rawDepth);
  if (!Number.isFinite(depth) || depth < 10 || depth > 2000) {
    const err = new Error('drain_depth_cm must be between 10 and 2000 cm.');
    err.statusCode = 400;
    throw err;
  }
  const rawLevel = Number(rawLevelCm);
  if (!Number.isFinite(rawLevel) || rawLevel < 0 || rawLevel > depth * 1.5) {
    const err = new Error('water_level_cm is out of valid sensor range.');
    err.statusCode = 400;
    throw err;
  }
  const level = Math.min(depth * 1.2, rawLevel);

  if (!Array.isArray(sensor.raw_window)) sensor.raw_window = [];
  if (!Array.isArray(sensor.pending_spike_vals)) sensor.pending_spike_vals = [];
  const prevMedian = sensor.raw_window.length >= 2 ? median(sensor.raw_window) : null;
  const isJump = prevMedian !== null && Math.abs(level - prevMedian) > SPIKE_THRESHOLD_CM;

  if (isJump) {
    // Pending regime-shift readings must mutually agree (prevents alternating +120 / -100 glitches shifting window!)
    const consistent = sensor.pending_spike_vals.length === 0
      || Math.abs(level - sensor.pending_spike_vals[sensor.pending_spike_vals.length - 1]) <= SPIKE_THRESHOLD_CM;
    if (!consistent) {
      sensor.pending_spike_vals = [level];
    } else if (sensor.pending_spike_vals.length < 2) {
      sensor.pending_spike_vals.push(level);
    } else {
      sensor.raw_window = [...sensor.pending_spike_vals, level].slice(-WINDOW_SIZE);
      sensor.pending_spike_vals = [];
      sensor.pending_spikes = 0;
    }

    if (sensor.pending_spike_vals.length > 0) {
      sensor.pending_spikes = sensor.pending_spike_vals.length;
      sensor.last_seen_at = nowIso;
      sensor.silent_since = null;
      sensor.status = sensor.last_pct_full >= WARN_THRESHOLD_PCT ? 'warning' : 'online';
      return {
        accepted: false,
        is_noise_spike: true,
        filtered_cm: sensor.last_filtered_cm ?? prevMedian,
        pct_full: sensor.last_pct_full ?? 0,
        triggered_alert: false,
        reason: `Rejected ultrasonic glitch spike (${level}cm vs median ${prevMedian.toFixed(1)}cm).`
      };
    }
  } else {
    sensor.pending_spike_vals = [];
    sensor.pending_spikes = 0;
    sensor.raw_window.push(level);
    if (sensor.raw_window.length > WINDOW_SIZE) sensor.raw_window.shift();
  }

  const filteredCm = Math.round(median(sensor.raw_window) * 10) / 10;
  const pctFull = Math.round((filteredCm / depth) * 1000) / 10;

  sensor.drain_depth_cm = depth;
  sensor.last_filtered_cm = filteredCm;
  sensor.last_pct_full = pctFull;
  sensor.last_seen_at = nowIso;
  sensor.silent_since = null;
  sensor.status = pctFull >= WARN_THRESHOLD_PCT ? 'warning' : 'online';

  if (pctFull >= WARN_THRESHOLD_PCT) {
    sensor.high_streak = (sensor.high_streak || 0) + 1;
  } else {
    sensor.high_streak = 0;
  }

  const triggeredAlert = sensor.high_streak >= CONSECUTIVE_REQUIRED && !sensor.active_case_id;
  return {
    accepted: true,
    is_noise_spike: false,
    filtered_cm: filteredCm,
    pct_full: pctFull,
    high_streak: sensor.high_streak,
    triggered_alert: triggeredAlert,
    reason: triggeredAlert
      ? `Sustained water rise (${pctFull}% full for ${sensor.high_streak} consecutive filtered readings) — opening hazard case!`
      : 'Filtered reading recorded.'
  };
}

function checkSilentSensors(store, nowMs = Date.now(), timeoutMs = DEFAULT_SILENT_TIMEOUT_MS) {
  if (!Array.isArray(store.iot_sensors)) return [];
  const silent = [];
  for (const s of store.iot_sensors) {
    // Clear active_case_id automatically once its linked case is closed so sensor can alert again!
    if (s.active_case_id) {
      const linked = (store.cases || []).find((c) => c.id === s.active_case_id);
      if (!linked || linked.status === 'verified_fixed') s.active_case_id = null;
    }
    if (!s.last_seen_at) continue;
    const ageMs = nowMs - new Date(s.last_seen_at).getTime();
    if (ageMs > timeoutMs) {
      if (s.status !== 'silent_fault') {
        s.status = 'silent_fault';
        s.silent_since = new Date(nowMs).toISOString();
      }
      silent.push({
        sensor_id: s.sensor_id,
        location_label: s.location_label,
        area_key: s.area_key,
        last_seen_at: s.last_seen_at,
        silent_minutes: Math.round(ageMs / 60000),
        status: 'silent_fault'
      });
    }
  }
  return silent;
}

// Fail closed unless IOT_DEVICE_TOKEN is configured (or explicit IOT_ALLOW_UNAUTHENTICATED_DEV=true)
function verifyDeviceToken(provided) {
  const expected = (process.env.IOT_DEVICE_TOKEN || '').trim();
  if (!expected) {
    return process.env.IOT_ALLOW_UNAUTHENTICATED_DEV === 'true';
  }
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  WARN_THRESHOLD_PCT,
  CONSECUTIVE_REQUIRED,
  DEFAULT_SILENT_TIMEOUT_MS,
  median,
  processSensorReading,
  checkSilentSensors,
  verifyDeviceToken
};
