'use strict';

// Shared team contract:
// drafted -> filed -> acknowledged -> claimed_fixed -> verified_fixed
// Plus: escalated, reopened

const VALID_STATUSES = new Set([
  'drafted',
  'filed',
  'acknowledged',
  'claimed_fixed',
  'verified_fixed',
  'escalated',
  'reopened'
]);

const ALLOWED_TRANSITIONS = Object.freeze({
  drafted: ['filed', 'escalated'],
  filed: ['acknowledged', 'claimed_fixed', 'escalated'],
  acknowledged: ['claimed_fixed', 'escalated'],
  claimed_fixed: ['verified_fixed', 'reopened', 'escalated'],
  escalated: ['acknowledged', 'claimed_fixed', 'reopened'],
  reopened: ['acknowledged', 'claimed_fixed', 'escalated'],
  verified_fixed: ['reopened']
});

const REPLY_TO_STATUS = Object.freeze({
  acknowledged: 'acknowledged',
  transferred: 'acknowledged',
  needs_info: 'acknowledged',
  claimed_fixed: 'claimed_fixed'
});

function isValidStatus(status) {
  return VALID_STATUSES.has(String(status || '').trim().toLowerCase());
}

function getAllowedNextStatuses(fromStatus) {
  const from = String(fromStatus || '').trim().toLowerCase();
  if (!VALID_STATUSES.has(from) || !Object.prototype.hasOwnProperty.call(ALLOWED_TRANSITIONS, from)) return [];
  return [...ALLOWED_TRANSITIONS[from]];
}

function canTransition(fromStatus, toStatus) {
  const from = String(fromStatus || '').trim().toLowerCase();
  const to = String(toStatus || '').trim().toLowerCase();
  if (!VALID_STATUSES.has(from) || !VALID_STATUSES.has(to)) return false;
  return (ALLOWED_TRANSITIONS[from] || []).includes(to);
}

function assertValidTransition(fromStatus, toStatus) {
  const from = String(fromStatus || '').trim().toLowerCase();
  const to = String(toStatus || '').trim().toLowerCase();
  if (!canTransition(from, to)) {
    const allowed = getAllowedNextStatuses(from);
    const err = new Error(
      `Invalid case status transition: "${from}" -> "${to}". Allowed: ${allowed.join(', ') || 'none'}.`
    );
    err.statusCode = 409;
    throw err;
  }
  return { from, to };
}

function canRolePerformTransition(role, fromStatus, toStatus, isOwner = false) {
  const r = String(role || '').trim().toLowerCase();
  const from = String(fromStatus || '').trim().toLowerCase();
  const to = String(toStatus || '').trim().toLowerCase();
  if (r === 'admin') return true;
  if (r === 'officer') {
    return ['acknowledged', 'claimed_fixed', 'escalated', 'reopened'].includes(to);
  }
  if (r === 'citizen' && isOwner) {
    if (from === 'drafted' && to === 'filed') return true;
    if (from === 'claimed_fixed' && (to === 'verified_fixed' || to === 'reopened')) return true;
    if (from === 'verified_fixed' && to === 'reopened') return true;
  }
  return false;
}

module.exports = {
  VALID_STATUSES,
  ALLOWED_TRANSITIONS,
  REPLY_TO_STATUS,
  isValidStatus,
  getAllowedNextStatuses,
  canTransition,
  assertValidTransition,
  canRolePerformTransition
};
