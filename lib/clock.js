'use strict';

// Controllable virtual clock for admin/demo Time Machine simulation.
// Bounded strictly within +/- 10 years of wall clock to prevent RangeError DoS.
const MAX_OFFSET_MS = 10 * 365 * 24 * 3600 * 1000;

let state = {
  offsetMs: 0,
  fixedIso: null,
  virtual: false
};

function nowDate() {
  if (state.fixedIso) return new Date(state.fixedIso);
  return new Date(Date.now() + state.offsetMs);
}

function nowIso() {
  return nowDate().toISOString();
}

function nowMs() {
  return nowDate().getTime();
}

function advanceMs(ms) {
  const delta = Number(ms);
  if (!Number.isFinite(delta)) {
    const err = new Error('Clock advance delta must be a finite number.');
    err.statusCode = 400;
    throw err;
  }
  const realNow = Date.now();
  const baseMs = state.fixedIso ? new Date(state.fixedIso).getTime() : realNow + state.offsetMs;
  const targetMs = baseMs + delta;
  if (!Number.isFinite(targetMs) || Math.abs(targetMs - realNow) > MAX_OFFSET_MS) {
    const err = new Error('Clock offset exceeds safe +/- 10 year simulation bound.');
    err.statusCode = 400;
    throw err;
  }
  if (state.fixedIso) {
    state.fixedIso = new Date(targetMs).toISOString();
  } else {
    state.offsetMs = Math.round(targetMs - realNow);
  }
  state.virtual = state.offsetMs !== 0 || Boolean(state.fixedIso);
  return getState();
}

function setIso(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || Math.abs(d.getTime() - Date.now()) > MAX_OFFSET_MS) {
    const err = new Error('Invalid or out-of-range ISO timestamp for clock.');
    err.statusCode = 400;
    throw err;
  }
  state.fixedIso = d.toISOString();
  state.offsetMs = 0;
  state.virtual = true;
  return getState();
}

function reset() {
  state = { offsetMs: 0, fixedIso: null, virtual: false };
  return getState();
}

function getState() {
  return {
    now: nowIso(),
    real_now: new Date().toISOString(),
    offset_ms: state.offsetMs,
    fixed_iso: state.fixedIso,
    virtual: state.virtual
  };
}

module.exports = { MAX_OFFSET_MS, nowDate, nowIso, nowMs, advanceMs, setIso, reset, getState };
