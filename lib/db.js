'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const clock = require('./clock');
const { assertValidTransition, canRolePerformTransition } = require('./state_machine');

function getStorePath() {
  if (process.env.STORE_PATH) return path.resolve(process.env.STORE_PATH);
  return process.env.VERCEL
    ? path.join('/tmp', 'sankatsaathi', 'data', 'store.json')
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
    zk_root_history: [],
    zk_epoch_members: [], // Stores HMAC(user_id) only — prevents Sybil registrations without linking to zk_commitments order
    metoo_nullifiers: []
  };
}

function isValidSupabaseHttpUrl(raw) {
  const url = String(raw || '').trim();
  if (!url || url.includes('your-project')) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

function isSupabaseAuthConfigured() {
  const url = (process.env.SUPABASE_URL || '').trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  if (!isValidSupabaseHttpUrl(url)) return false;
  if (!anonKey || anonKey.includes('your_supabase')) return false;
  return true;
}

function isSupabaseConfigured() {
  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!isValidSupabaseHttpUrl(url)) return false;
  if (!key || key.includes('your_supabase')) return false;
  return true;
}

// Per-key async mutex (mirrors Postgres pg_advisory_xact_lock)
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
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return emptyStore();
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Store file is corrupted (expected JSON object).');
  }
  const base = emptyStore();
  for (const key of Object.keys(base)) {
    if (Array.isArray(base[key])) {
      if (parsed[key] !== undefined && !Array.isArray(parsed[key])) {
        throw new Error(`Store file is corrupted ("${key}" must be an array).`);
      }
      base[key] = parsed[key] || [];
    }
  }
  base.version = parsed.version || 2;
  return base;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function saveStore(store) {
  atomicWriteJson(getStorePath(), store);
}

function haversineMeters(a, b) {
  if (!a || !b || !Number.isFinite(a.lat) || !Number.isFinite(a.lng) || !Number.isFinite(b.lat) || !Number.isFinite(b.lng)) {
    return Infinity;
  }
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.min(1, Math.max(0,
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  ));
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

function findNearbyOpenCase(store, { lat, lng, department, category = '', radiusMeters = 250, filterFn = null }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0) return null;
  const catLower = String(category || '').trim().toLowerCase();
  let best = null;
  let bestDist = Infinity;
  for (const c of store.cases) {
    if (c.status === 'verified_fixed') continue;
    if (department && c.department !== department) continue;
    if (catLower && String(c.category || '').trim().toLowerCase() !== catLower) continue;
    if (filterFn && !filterFn(c)) continue;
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
  if (!user?.id || !caseRow?.id) return false;
  if (user.role === 'officer' || user.role === 'admin') return true;
  if (typeof caseRow.owner_id === 'string' && caseRow.owner_id === user.id) return true;
  return store.reports.some(
    (r) => typeof r.case_id === 'string' && typeof r.user_id === 'string' && r.case_id === caseRow.id && r.user_id === user.id
  );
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
  const nextId = store.case_events.reduce(
    (max, e) => (Number.isSafeInteger(e?.id) && e.id > max ? e.id : max),
    0
  ) + 1;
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
  let raw;
  try {
    raw = fs.readFileSync(fpPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function publishDailyFingerprint(store) {
  const verification = verifyEventChain(store);
  const day = clock.nowIso().slice(0, 10);
  const existingAll = readDailyFingerprints();
  const existingToday = existingAll.find((x) => x.day === day);
  // Never overwrite a valid published anchor with a tampered chain hash!
  if (existingToday?.chain_ok && !verification.ok) {
    return { ...existingToday, tamper_alert: true, current_chain_ok: false };
  }
  const latest = store.case_events.length ? store.case_events[store.case_events.length - 1] : null;
  const entry = {
    day,
    latest_event_id: latest ? latest.id : 0,
    chain_head_hash: latest ? latest.event_hash : 'GENESIS',
    event_count: store.case_events.length,
    chain_ok: verification.ok,
    published_at: clock.nowIso()
  };
  const all = existingAll.filter((x) => x.day !== day);
  all.push(entry);
  all.sort((a, b) => a.day.localeCompare(b.day));
  atomicWriteJson(getFingerprintsPath(), all.slice(-365));
  return entry;
}

function transitionCaseStatus(store, { caseRow, toStatus, actor = null, eventType = 'status_changed', details = {}, bypassRole = false }) {
  if (!caseRow) {
    const err = new Error('Case not found.');
    err.statusCode = 404;
    throw err;
  }
  const { from, to } = assertValidTransition(caseRow.status, toStatus);
  if (!bypassRole) {
    const isOwner = Boolean(actor?.id && typeof caseRow.owner_id === 'string' && caseRow.owner_id === actor.id);
    if (!actor || !canRolePerformTransition(actor.role, from, to, isOwner)) {
      const err = new Error(`Role "${actor?.role || 'anonymous'}" cannot transition case from "${from}" to "${to}".`);
      err.statusCode = 403;
      throw err;
    }
  }
  caseRow.status = to;
  caseRow.updated_at = clock.nowIso();
  if (to === 'escalated' && !caseRow.auto_escalated_at) {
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
  const h = typeof sha256Hash === 'string' ? sha256Hash.trim().toLowerCase() : '';
  if (!h) return false;
  return (
    store.reports.some((r) => typeof r.photo_hash === 'string' && r.photo_hash.trim().toLowerCase() === h) ||
    store.evidence_photos.some((p) => typeof p.sha256_hash === 'string' && p.sha256_hash.trim().toLowerCase() === h)
  );
}

function sanitizeCaseForResponse(store, caseRow) {
  if (!caseRow) return null;
  const evidenceSet = new Set();
  const evidence = store.evidence_photos
    .filter((e) => e.case_id === caseRow.id)
    .map((e) => {
      evidenceSet.add(e.id);
      return {
        id: e.id,
        case_id: e.case_id,
        mime_type: e.mime_type,
        size_bytes: e.size_bytes,
        sha256_hash: e.sha256_hash,
        kind: e.kind,
        is_reused: Boolean(e.is_reused),
        metadata_stripped: Boolean(e.metadata_stripped),
        url: `/api/evidence/${e.id}`,
        created_at: e.created_at
      };
    });
  const reports = store.reports
    .filter((r) => r.case_id === caseRow.id)
    .map((r) => {
      const hasValidEvidence = Boolean(r.photo_id && evidenceSet.has(r.photo_id));
      return {
        id: r.id,
        case_id: r.case_id,
        user_id: r.user_id,
        description: r.description,
        language_code: r.language_code,
        photo_hash: r.photo_hash,
        is_reused_photo: Boolean(r.is_reused_photo),
        has_photo: hasValidEvidence,
        photo_url: hasValidEvidence ? `/api/evidence/${r.photo_id}` : null,
        created_at: r.created_at
      };
    });
  const replies = store.department_replies
    .filter((x) => x.case_id === caseRow.id)
    .map((x) => ({
      id: x.id,
      case_id: x.case_id,
      reply_label: x.reply_label,
      injection_detected: Boolean(x.injection_detected),
      analysis_source: x.analysis_source || null,
      message: x.message,
      is_simulated: Boolean(x.is_simulated),
      created_at: x.created_at
    }));
  const localEvents = store.case_events.filter((e) => e.case_id === caseRow.id);
  const eventSource = localEvents.length
    ? localEvents
    : (Array.isArray(caseRow._remote_events) ? caseRow._remote_events : []);
  const events = eventSource.map((e) => ({
    id: e.id,
    case_id: e.case_id,
    event_type: e.event_type,
    from_status: e.from_status,
    to_status: e.to_status,
    details: e.details,
    prev_hash: e.prev_hash || 'GENESIS',
    event_hash: e.event_hash || '',
    created_at: e.created_at
  }));
  const anonymousMetooCount = Array.isArray(store.metoo_nullifiers)
    ? store.metoo_nullifiers.filter((n) => n.case_id === caseRow.id).length
    : 0;
  const scansCount = Array.isArray(store.damage_scans)
    ? store.damage_scans.filter((s) => s.case_id === caseRow.id).length
    : 0;
  return {
    id: caseRow.id,
    ticket_code: caseRow.ticket_code,
    owner_id: caseRow.owner_id,
    source: caseRow.source || 'citizen_report',
    title: caseRow.title,
    category: caseRow.category,
    department: caseRow.department,
    department_name: caseRow.department_name,
    urgency: caseRow.urgency,
    status: caseRow.status,
    is_hazard: Boolean(caseRow.is_hazard),
    is_simulated: Boolean(caseRow.is_simulated),
    lat: caseRow.lat,
    lng: caseRow.lng,
    location_label: caseRow.location_label,
    area_key: caseRow.area_key,
    sla_hours: caseRow.sla_hours,
    due_at: caseRow.due_at,
    auto_escalated_at: caseRow.auto_escalated_at,
    escalation_target: caseRow.escalation_target,
    english_letter: caseRow.english_letter,
    regional_summary: caseRow.regional_summary,
    rule_version: caseRow.rule_version,
    rule_source: caseRow.rule_source,
    ai_suggestion: caseRow.ai_suggestion || null,
    code_decision: caseRow.code_decision || null,
    created_at: caseRow.created_at,
    updated_at: caseRow.updated_at,
    anonymous_metoo_count: anonymousMetooCount,
    scans_count: scansCount,
    reports,
    replies,
    evidence,
    events
  };
}

function deriveCoarseAreaKey(rawArea) {
  const cleaned = String(rawArea || '').trim().toLowerCase();
  if (!cleaned) return 'unspecified';
  const withoutNum = cleaned.replace(/^\s*(?:flat|house|plot|shop|no\.?|#)?\s*\d+[a-z\-\/]*\s*/i, '').trim();
  return (withoutNum || cleaned).slice(0, 48);
}

function sanitizeCaseForPublicHazard(c) {
  const safeDept = String(c.department || 'civic').replace(/[^a-z_]/gi, '').slice(0, 32);
  return {
    id: c.id,
    ticket_code: c.ticket_code,
    category: String(c.category || safeDept).slice(0, 60),
    department: safeDept,
    status: c.status,
    urgency: c.urgency,
    area_key: deriveCoarseAreaKey(c.area_key),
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
    provider: p.provider || 'email',
    is_simulated: Boolean(p.is_simulated),
    created_at: p.created_at
  };
}

function generateTicketCode(existingCases = null) {
  const year = clock.nowDate().getFullYear();
  const used = existingCases ? new Set(existingCases.map((c) => c.ticket_code)) : null;
  for (let i = 0; i < 20; i += 1) {
    const code = `SS-${year}-${crypto.randomInt(100000, 1000000)}`;
    if (!used || !used.has(code)) return code;
  }
  return `SS-${year}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

module.exports = {
  getStorePath,
  getFingerprintsPath,
  isSupabaseAuthConfigured,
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
  deriveCoarseAreaKey,
  sanitizeProfile,
  generateTicketCode
};
