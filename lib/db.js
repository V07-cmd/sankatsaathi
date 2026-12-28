'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { assertValidTransition, canRolePerformTransition } = require('./state_machine');

function getStorePath() {
  return process.env.STORE_PATH
    ? path.resolve(process.env.STORE_PATH)
    : path.join(__dirname, '..', 'data', 'store.json');
}

function emptyStore() {
  return {
    version: 1,
    profiles: [],
    sessions: [],
    cases: [],
    reports: [],
    department_replies: [],
    evidence_photos: [],
    case_events: []
  };
}

function isSupabaseConfigured() {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return Boolean(url && key && !url.includes('your-project') && !key.includes('your_supabase'));
}

function loadStore() {
  const storePath = getStorePath();
  try {
    if (!fs.existsSync(storePath)) return emptyStore();
    const raw = fs.readFileSync(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...emptyStore(), ...parsed };
  } catch {
    return emptyStore();
  }
}

function saveStore(store) {
  const storePath = getStorePath();
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, storePath);
}

function haversineMeters(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

function findNearbyOpenCase(store, { lat, lng, department, radiusMeters = 250 }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best = null;
  let bestDist = Infinity;
  for (const c of store.cases) {
    if (c.status === 'verified_fixed') continue;
    if (department && c.department !== department) continue;
    if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) continue;
    const dist = haversineMeters({ lat, lng }, { lat: c.lat, lng: c.lng });
    if (dist <= radiusMeters && dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best ? { caseRow: best, distanceMeters: Math.round(bestDist) } : null;
}

function isUserCaseParty(store, user, caseRow) {
  if (!user || !caseRow) return false;
  if (user.role === 'officer' || user.role === 'admin') return true;
  if (caseRow.owner_id === user.id) return true;
  return store.reports.some((r) => r.case_id === caseRow.id && r.user_id === user.id);
}

function appendCaseEvent(store, { caseId, actorId = null, eventType, fromStatus = null, toStatus = null, details = {} }) {
  const nextId = store.case_events.length
    ? store.case_events[store.case_events.length - 1].id + 1
    : 1;
  const ev = {
    id: nextId,
    case_id: caseId,
    actor_id: actorId,
    event_type: eventType,
    from_status: fromStatus,
    to_status: toStatus,
    details,
    created_at: new Date().toISOString()
  };
  store.case_events.push(ev);
  return ev;
}

function transitionCaseStatus(store, { caseRow, toStatus, actor = null, eventType = 'status_changed', details = {}, bypassRole = false }) {
  const { from, to } = assertValidTransition(caseRow.status, toStatus);
  if (!bypassRole) {
    const isOwner = Boolean(actor && isUserCaseParty(store, actor, caseRow));
    if (!actor || !canRolePerformTransition(actor.role, from, to, isOwner)) {
      const err = new Error(`Role "${actor?.role || 'anonymous'}" cannot transition case from "${from}" to "${to}".`);
      err.statusCode = 403;
      throw err;
    }
  }
  caseRow.status = to;
  caseRow.updated_at = new Date().toISOString();
  if (to === 'escalated' && !caseRow.auto_escalated_at && eventType === 'auto_escalated') {
    caseRow.auto_escalated_at = caseRow.updated_at;
  }
  const ev = appendCaseEvent(store, {
    caseId: caseRow.id,
    actorId: actor?.id || null,
    eventType,
    fromStatus: from,
    toStatus: to,
    details
  });
  return { caseRow, event: ev };
}

function isPhotoHashReused(store, sha256Hash) {
  if (!sha256Hash) return false;
  return (
    store.reports.some((r) => r.photo_hash === sha256Hash) ||
    store.evidence_photos.some((p) => p.sha256_hash === sha256Hash)
  );
}

function sanitizeCaseForResponse(store, caseRow) {
  const reports = store.reports
    .filter((r) => r.case_id === caseRow.id)
    .map((r) => ({
      id: r.id,
      case_id: r.case_id,
      user_id: r.user_id,
      description: r.description,
      language_code: r.language_code,
      photo_hash: r.photo_hash,
      is_reused_photo: Boolean(r.is_reused_photo),
      has_photo: Boolean(r.photo_id || r.photo_path),
      photo_url: r.photo_id ? `/api/evidence/${r.photo_id}` : null,
      created_at: r.created_at
    }));
  const replies = store.department_replies.filter((x) => x.case_id === caseRow.id);
  const evidence = store.evidence_photos
    .filter((e) => e.case_id === caseRow.id)
    .map((e) => ({
      id: e.id,
      case_id: e.case_id,
      uploaded_by: e.uploaded_by,
      mime_type: e.mime_type,
      size_bytes: e.size_bytes,
      sha256_hash: e.sha256_hash,
      kind: e.kind,
      is_reused: Boolean(e.is_reused),
      metadata_stripped: Boolean(e.metadata_stripped),
      url: `/api/evidence/${e.id}`,
      created_at: e.created_at
    }));
  const events = store.case_events.filter((e) => e.case_id === caseRow.id);
  return {
    ...caseRow,
    is_simulated: Boolean(caseRow.is_simulated),
    reports,
    replies,
    evidence,
    events
  };
}

function sanitizeCaseForPublicHazard(c) {
  return {
    id: c.id,
    ticket_code: c.ticket_code,
    category: c.category,
    department: c.department,
    status: c.status,
    urgency: c.urgency,
    area_key: c.area_key,
    is_simulated: Boolean(c.is_simulated),
    // Coarse rounded coordinates only — no exact resident address/PII!
    approx_lat: Number.isFinite(c.lat) ? Math.round(c.lat * 100) / 100 : null,
    approx_lng: Number.isFinite(c.lng) ? Math.round(c.lng * 100) / 100 : null,
    created_at: c.created_at,
    due_at: c.due_at
  };
}

function sanitizeProfile(p) {
  if (!p) return null;
  return {
    id: p.id,
    email: p.email,
    name: p.name,
    role: p.role,
    is_simulated: Boolean(p.is_simulated),
    created_at: p.created_at
  };
}

function generateTicketCode() {
  return `SS-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
}

module.exports = {
  getStorePath,
  isSupabaseConfigured,
  loadStore,
  saveStore,
  haversineMeters,
  findNearbyOpenCase,
  isUserCaseParty,
  appendCaseEvent,
  transitionCaseStatus,
  isPhotoHashReused,
  sanitizeCaseForResponse,
  sanitizeCaseForPublicHazard,
  sanitizeProfile,
  generateTicketCode
};
