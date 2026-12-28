'use strict';

// Controllable virtual clock for Time Machine simulation & deadline testing.
// When offsetMs === 0 and fixedIso === null, returns real wall-clock time.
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
  const delta = Number(ms) || 0;
  if (state.fixedIso) {
    state.fixedIso = new Date(new Date(state.fixedIso).getTime() + delta).toISOString();
  } else {
    state.offsetMs += delta;
  }
  state.virtual = state.offsetMs !== 0 || Boolean(state.fixedIso);
  return getState();
}

function setIso(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    const err = new Error('Invalid ISO timestamp for clock.');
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

module.exports = { nowDate, nowIso, nowMs, advanceMs, setIso, reset, getState };
