'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const clock = require('./clock');
const { assertValidTransition, canRolePerformTransition } = require('./state_machine');

function getStorePath() {
  return process.env.STORE_PATH
    ? path.resolve(process.env.STORE_PATH)
    : path.join(__dirname, '..', 'data', 'store.json');
}

function getFingerprintsPath() {
  return process.env.FINGERPRINTS_PATH
    ? path.resolve(process.env.FINGERPRINTS_PATH)
    : path.join(path.dirname(getStorePath()), 'daily_fingerprints.json');
}

function emptyStore() {
  return {
    version: 2,
    profiles: [],
    sessions: [],
    cases: [],
    reports: [],
    department_replies: [],
    evidence_photos: [],
    case_events: [],
    escalation_jobs: [],
    pending_voice_notes: [],
    damage_scans: [],
    iot_sensors: [],
    zk_commitments: [],
    metoo_nullifiers: []
  };
}

function isSupabaseConfigured() {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return Boolean(url && key && !url.includes('your-project') && !key.includes('your_supabase'));
}

// Per-category async mutex (Node equivalent of Postgres pg_advisory_xact_lock)
const categoryLocks = new Map();
async function withCategoryLock(lockKey, fn) {
  const key = String(lockKey || '__global__').toLowerCase();
  const prev = categoryLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  categoryLocks.set(key, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (categoryLocks.get(key) === next) categoryLocks.delete(key);
  }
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
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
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

function findNearbyOpenCase(store, { lat, lng, department, category = '', radiusMeters = 250 }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const catLower = String(category || '').trim().toLowerCase();
  let best = null;
  let bestDist = Infinity;
  for (const c of store.cases) {
    if (c.status === 'verified_fixed') continue;
    if (department && c.department !== department) continue;
    if (catLower && String(c.category || '').trim().toLowerCase() !== catLower) continue;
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

// ---------------------------------------------------------------------------
// Tamper-evident hash chain for case_events + daily fingerprint publishing
// ---------------------------------------------------------------------------
function computeEventHash(ev) {
  const payload = [
    ev.prev_hash || 'GENESIS',
    String(ev.id),
    String(ev.case_id || ''),
    String(ev.event_type || ''),
    String(ev.from_status || ''),
    String(ev.to_status || ''),
    JSON.stringify(ev.details || {}),
    String(ev.created_at || '')
  ].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function appendCaseEvent(store, { caseId, actorId = null, eventType, fromStatus = null, toStatus = null, details = {} }) {
  const prev = store.case_events.length ? store.case_events[store.case_events.length - 1] : null;
  const nextId = prev ? prev.id + 1 : 1;
  const prevHash = prev?.event_hash || 'GENESIS';
  const ev = {
    id: nextId,
    case_id: caseId,
    actor_id: actorId,
    event_type: eventType,
    from_status: fromStatus,
    to_status: toStatus,
    details,
    created_at: clock.nowIso(),
    prev_hash: prevHash,
    event_hash: ''
  };
  ev.event_hash = computeEventHash(ev);
  store.case_events.push(ev);
  return ev;
}

function verifyEventChain(store) {
  let expectedPrev = 'GENESIS';
  for (const ev of store.case_events) {
    if ((ev.prev_hash || 'GENESIS') !== expectedPrev) {
      return {
        ok: false,
        total_events: store.case_events.length,
        broken_at_id: ev.id,
        reason: `prev_hash mismatch at event #${ev.id}`
      };
    }
    const recomputed = computeEventHash(ev);
    if (ev.event_hash !== recomputed) {
      return {
        ok: false,
        total_events: store.case_events.length,
        broken_at_id: ev.id,
        reason: `event_hash mismatch at event #${ev.id} (row was modified after creation)`
      };
    }
    expectedPrev = ev.event_hash;
  }
  return {
    ok: true,
    total_events: store.case_events.length,
    head_hash: expectedPrev,
    verified_at: clock.nowIso()
  };
}

function readDailyFingerprints() {
  const fpPath = getFingerprintsPath();
  try {
    if (!fs.existsSync(fpPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(fpPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function publishDailyFingerprint(store) {
  const verification = verifyEventChain(store);
  const day = clock.nowIso().slice(0, 10);
  const latest = store.case_events.length ? store.case_events[store.case_events.length - 1] : null;
  const entry = {
    day,
    latest_event_id: latest ? latest.id : 0,
    chain_head_hash: latest ? latest.event_hash : 'GENESIS',
    event_count: store.case_events.length,
    chain_ok: verification.ok,
    published_at: clock.nowIso()
  };
  const all = readDailyFingerprints().filter((x) => x.day !== day);
  all.push(entry);
  all.sort((a, b) => a.day.localeCompare(b.day));
  const fpPath = getFingerprintsPath();
  fs.mkdirSync(path.dirname(fpPath), { recursive: true });
  const tmp = `${fpPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all.slice(-365), null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, fpPath);
  return entry;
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
  caseRow.updated_at = clock.nowIso();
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
  const anonymousMetooCount = Array.isArray(store.metoo_nullifiers)
    ? store.metoo_nullifiers.filter((n) => n.case_id === caseRow.id).length
    : 0;
  const scansCount = Array.isArray(store.damage_scans)
    ? store.damage_scans.filter((s) => s.case_id === caseRow.id).length
    : 0;
  return {
    ...caseRow,
    is_simulated: Boolean(caseRow.is_simulated),
    anonymous_metoo_count: anonymousMetooCount,
    scans_count: scansCount,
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
  return `SS-${clock.nowDate().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
}

module.exports = {
  getStorePath,
  getFingerprintsPath,
  isSupabaseConfigured,
  withCategoryLock,
  loadStore,
  saveStore,
  haversineMeters,
  findNearbyOpenCase,
  isUserCaseParty,
  computeEventHash,
  appendCaseEvent,
  verifyEventChain,
  readDailyFingerprints,
  publishDailyFingerprint,
  transitionCaseStatus,
  isPhotoHashReused,
  sanitizeCaseForResponse,
  sanitizeCaseForPublicHazard,
  sanitizeProfile,
  generateTicketCode
};
