'use strict';

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const clock = require('../lib/clock');
const {
  isSupabaseAuthConfigured,
  isSupabaseConfigured,
  withCategoryLock,
  loadStore,
  saveStore,
  haversineMeters,
  findNearbyOpenCase,
  isUserCaseParty,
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
} = require('../lib/db');
const {
  isJudgeDemoEnabled,
  getJudgeDemoConfig,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireRole,
  registerWithSupabaseOrLocal,
  loginWithSupabaseOrLocal,
  createSessionFromSupabaseToken,
  logoutSession,
  updateUserRole
} = require('../lib/auth');
const {
  MAX_PHOTO_BYTES,
  ALLOWED_MIME_TYPES,
  validateAndSanitizePhoto,
  savePrivatePhoto,
  deletePrivatePhoto,
  readPrivatePhoto
} = require('../lib/photo_security');
const { REPLY_TO_STATUS, VALID_STATUSES, getAllowedNextStatuses } = require('../lib/state_machine');
const { createRateLimiter } = require('../lib/rate_limit');
const {
  checkLoginLockout,
  recordLoginFailure,
  clearLoginFailures,
  checkDuplicateReportSpam,
  getSecuritySnapshot
} = require('../lib/security_shield');
const {
  getSupabaseHost,
  verifySupabaseConnection,
  syncProfileToSupabase,
  syncCaseToSupabase,
  syncReportToSupabase,
  syncReplyToSupabase,
  syncCaseEventToSupabase,
  uploadEvidenceToSupabase,
  fetchCasesForUserFromSupabase,
  fetchCaseByIdFromSupabase,
  fetchEvidenceMetaFromSupabase,
  downloadEvidenceFromSupabase
} = require('../lib/supabase_sync');
const { readOutbox, queueTestEmail } = require('../lib/email');
const { runEscalationSweep } = require('../lib/scheduler');
const { analyzeDepartmentReply } = require('../lib/reply_reader');
const { savePendingVoiceNote } = require('../lib/outage_queue');
const { detectHazard } = require('../lib/hazard');
const {
  MAX_VIDEO_BYTES,
  REFERENCE_OBJECTS_MM,
  hasColmap,
  analyzePointCloud,
  compareScans,
  saveScanVideo
} = require('../lib/damage_scan');
const { hasOpenCV, verifySameSpot } = require('../lib/ghost_match');
const {
  DEFAULT_SILENT_TIMEOUT_MS,
  processSensorReading,
  checkSilentSensors,
  verifyDeviceToken
} = require('../lib/iot_drain');
const {
  hasSemaphore,
  sha256Hex,
  computeGroupMerkleRoot,
  computeExternalNullifier,
  verifyAnonymousSupportProof
} = require('../lib/zk_metoo');
const { hasOrTools, optimizeCrewRoute } = require('../lib/crew_router');

const ZK_EPOCH_SECRET = process.env.ZK_EPOCH_SECRET || crypto.randomBytes(32).toString('hex');

function parseOptionalCoord(raw) {
  if (raw === undefined || raw === null) return { provided: false, value: null };
  if (typeof raw === 'string' && raw.trim() === '') return { provided: false, value: null };
  if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') {
    return { provided: true, value: NaN };
  }
  return { provided: true, value: Number(raw) };
}

function validateOAuthRedirect(raw, fallbackOrigin) {
  if (typeof raw !== 'string' || !raw.trim()) return `${fallbackOrigin}/`;
  const candidate = raw.trim().slice(0, 300);
  if (candidate.startsWith('/') && !candidate.startsWith('//')) {
    return `${fallbackOrigin}${candidate}`;
  }
  const allowed = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    const parsed = new URL(candidate);
    if (parsed.origin === fallbackOrigin || allowed.includes(parsed.origin)) {
      return parsed.toString();
    }
  } catch {}
  return `${fallbackOrigin}/`;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function asTrimmedString(v, fallback = '') {
  return typeof v === 'string' ? v.trim() : fallback;
}

function createTeammateBRouter({ routingRules, departmentById, classifyByKeywords, callReplyModel = null }) {
  const router = express.Router();
  const ruleVersion = routingRules.version || '2.0.0';
  const ruleSource = 'routing_rules.json';

  const authLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 30, name: 'auth' });
  const writeLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 600, name: 'write' });

  const mediaUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_PHOTO_BYTES + 1024,
      files: 1,
      fields: 20,
      fieldSize: 32 * 1024,
      parts: 25
    },
    fileFilter: (_req, file, cb) => {
      const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
      // Let validateAndSanitizePhoto verify magic bytes if octet-stream; reject obvious non-image types early
      if (mime && mime !== 'application/octet-stream' && !ALLOWED_MIME_TYPES.has(mime)) {
        const err = new Error('Only JPEG, PNG, or WebP images are allowed.');
        err.statusCode = 415;
        return cb(err);
      }
      return cb(null, true);
    }
  });

  function parseOptionalMedia(req, res, next) {
    mediaUpload.fields([
      { name: 'photo', maxCount: 1 },
      { name: 'audio', maxCount: 1 }
    ])(req, res, (err) => {
      if (!err) {
        req.file = req.files?.photo?.[0] || null;
        req.audioFile = req.files?.audio?.[0] || null;
        return next();
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `Uploaded file exceeds ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB limit.` });
      }
      return res.status(err.statusCode || 400).json({ error: err.message || 'Invalid file upload.' });
    });
  }

  function handleRouteError(res, err, label) {
    const status = err.statusCode || 500;
    if (status >= 500) {
      console.error(`[${label}]`, err);
      return res.status(status).json({ error: 'Internal server error.' });
    }
    return res.status(status).json({ error: err.message || 'Request failed.' });
  }

  // -------------------------------------------------------------------------
  // Auth & Roles (Local scrypt + Supabase Auth + Postgres SQL profiles)
  // -------------------------------------------------------------------------
  function mergeRemoteBundleIntoStore(store, bundle) {
    if (!bundle) return false;
    const remoteCases = Array.isArray(bundle.cases)
      ? bundle.cases
      : (bundle.caseRow ? [bundle.caseRow] : []);
    if (!remoteCases.length) return false;

    const eventsByCase = new Map();
    for (const ev of (bundle.events || [])) {
      if (!eventsByCase.has(ev.case_id)) eventsByCase.set(ev.case_id, []);
      eventsByCase.get(ev.case_id).push(ev);
    }

    let dirty = false;
    for (const rc of remoteCases) {
      const existing = store.cases.find((c) => c.id === rc.id);
      const rEvents = eventsByCase.get(rc.id) || [];
      if (!existing) {
        store.cases.push({ ...rc, _remote_events: rEvents });
        dirty = true;
      } else {
        const remoteTs = new Date(rc.updated_at || rc.created_at || 0).getTime();
        const localTs = new Date(existing.updated_at || existing.created_at || 0).getTime();
        if (remoteTs > localTs) {
          existing.status = rc.status;
          existing.due_at = rc.due_at || existing.due_at;
          existing.auto_escalated_at = rc.auto_escalated_at || existing.auto_escalated_at;
          existing.updated_at = rc.updated_at;
          if (rc.english_letter) existing.english_letter = rc.english_letter;
          if (rc.regional_summary) existing.regional_summary = rc.regional_summary;
          dirty = true;
        }
        if (rEvents.length && !store.case_events.some((e) => e.case_id === rc.id)) {
          existing._remote_events = rEvents;
          dirty = true;
        }
      }
    }

    const reportIds = new Set(store.reports.map((r) => r.id));
    for (const rr of (bundle.reports || [])) {
      if (rr?.id && !reportIds.has(rr.id)) {
        store.reports.push(rr);
        reportIds.add(rr.id);
        dirty = true;
      }
    }

    const replyIds = new Set(store.department_replies.map((r) => r.id));
    for (const rp of (bundle.replies || [])) {
      if (rp?.id && !replyIds.has(rp.id)) {
        store.department_replies.push(rp);
        replyIds.add(rp.id);
        dirty = true;
      }
    }

    const evIds = new Set(store.evidence_photos.map((e) => e.id));
    for (const ep of (bundle.evidence || [])) {
      if (ep?.id && !evIds.has(ep.id)) {
        store.evidence_photos.push(ep);
        evIds.add(ep.id);
        dirty = true;
      }
    }

    if (dirty) saveStore(store);
    return dirty;
  }

  router.get('/auth/config', (_req, res) => {
    const sbAuth = isSupabaseAuthConfigured();
    const sbSql = isSupabaseConfigured();
    const demoEnabled = isJudgeDemoEnabled();
    const demo = demoEnabled ? getJudgeDemoConfig() : null;
    res.json({
      supabase_configured: sbSql,
      supabase_auth_configured: sbAuth,
      supabase_host: getSupabaseHost(),
      // Direct Google OAuth is active when Supabase Auth is configured
      google_oauth_available: sbAuth,
      storage_mode: sbSql ? 'supabase_sql_and_local_mirror' : 'local_json_store',
      auth_mode: sbAuth ? 'supabase_and_local_auth' : 'local_auth',
      phone_otp_available: false,
      judge_demo_available: demoEnabled,
      judge_demo: demo
        ? {
            email: demo.email,
            password: demo.password,
            name: demo.name,
            role: demo.role
          }
        : null,
      rule_version: ruleVersion
    });
  });

  router.post('/auth/register', authLimiter, async (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const { email, password, name } = req.body;
      const result = await registerWithSupabaseOrLocal({ email, password, name });
      if (result.token) setSessionCookie(res, result.token, req);
      return res.status(201).json({ ok: true, ...result });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/auth/register');
    }
  });

  router.post('/auth/login', authLimiter, async (req, res) => {
    const { email, password } = req.body || {};
    const lock = checkLoginLockout(req, email);
    if (lock.locked) {
      res.set('Retry-After', String(lock.retrySec));
      return res.status(429).json({
        error: `Too many failed login attempts. Account temporarily locked for ${lock.retrySec}s.`
      });
    }
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const result = await loginWithSupabaseOrLocal({ email, password });
      clearLoginFailures(lock.key);
      setSessionCookie(res, result.token, req);
      return res.json({ ok: true, ...result });
    } catch (err) {
      recordLoginFailure(req, lock.key);
      return handleRouteError(res, err, 'POST /api/auth/login');
    }
  });

  router.post('/auth/supabase-session', authLimiter, async (req, res) => {
    try {
      const bodyToken = isPlainObject(req.body) ? asTrimmedString(req.body.access_token) : '';
      const authHeader = String(req.headers.authorization || '');
      const headerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const accessToken = bodyToken || headerToken;
      if (!accessToken) return res.status(400).json({ error: 'Supabase access_token is required.' });
      const result = await createSessionFromSupabaseToken(accessToken);
      setSessionCookie(res, result.token, req);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/auth/supabase-session');
    }
  });

  router.post('/auth/logout', authLimiter, (req, res) => {
    logoutSession(req);
    clearSessionCookie(res, req);
    return res.json({ ok: true });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    return res.json({ ok: true, user: sanitizeProfile(req.user) });
  });

  router.get('/auth/google', authLimiter, (req, res) => {
    if (!isSupabaseAuthConfigured()) {
      return res.status(501).json({
        error: 'Google login requires SUPABASE_URL + SUPABASE_ANON_KEY (with Google provider enabled in Supabase Auth).'
      });
    }
    const configuredBase = (process.env.APP_BASE_URL || '').replace(/\/$/, '');
    const fallbackOrigin = configuredBase || `${req.protocol}://${req.get('host')}`;
    const redirectTo = validateOAuthRedirect(req.query.redirect_to, fallbackOrigin);
    const base = process.env.SUPABASE_URL.replace(/\/$/, '');
    return res.redirect(302, `${base}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`);
  });

  // Admin-only role & ops endpoints
  router.get('/admin/users', requireRole('admin'), (req, res) => {
    const store = loadStore();
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const users = store.profiles.slice(offset, offset + limit).map(sanitizeProfile);
    return res.json({ ok: true, total: store.profiles.length, users });
  });

  router.post('/admin/users/:id/role', writeLimiter, requireRole('admin'), (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const updated = updateUserRole(req.params.id, req.body.role);
      return res.json({ ok: true, user: updated });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/admin/users/:id/role');
    }
  });

  router.post('/admin/run-escalation-sweep', writeLimiter, requireRole('admin'), (req, res) => {
    const forceRecover = Boolean(req.body?.force_recover);
    return res.json({ ok: true, ...runEscalationSweep(clock.nowDate(), { forceRecover }) });
  });

  router.get('/admin/pending-voice', requireRole('admin', 'officer'), (_req, res) => {
    const store = loadStore();
    const items = (store.pending_voice_notes || []).map((v) => ({
      id: v.id,
      mime_type: v.mime_type,
      size_bytes: v.size_bytes,
      status: v.status,
      language_code: v.language_code,
      case_id: v.case_id,
      outage_reason: v.outage_reason,
      created_at: v.created_at
    }));
    return res.json({ ok: true, count: items.length, items });
  });

  router.get('/email/outbox', requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, test_mode: true, items: readOutbox().slice(-100).reverse() });
  });

  // -------------------------------------------------------------------------
  // Public Tamper-Evident Audit Endpoints (GET is strictly read-only!)
  // -------------------------------------------------------------------------
  router.get('/audit/verify', (_req, res) => {
    const store = loadStore();
    const result = verifyEventChain(store);
    return res.status(result.ok ? 200 : 409).json(result);
  });

  router.get('/audit/fingerprint', (_req, res) => {
    const store = loadStore();
    const verification = verifyEventChain(store);
    const latest = store.case_events.length ? store.case_events[store.case_events.length - 1] : null;
    return res.json({
      ok: verification.ok,
      today: {
        day: clock.nowIso().slice(0, 10),
        latest_event_id: latest ? latest.id : 0,
        chain_head_hash: latest ? latest.event_hash : 'GENESIS',
        event_count: store.case_events.length,
        chain_ok: verification.ok
      },
      published_history: readDailyFingerprints().slice(-30)
    });
  });

  router.post('/audit/fingerprint', requireRole('admin'), (_req, res) => {
    const store = loadStore();
    const latest = publishDailyFingerprint(store);
    return res.json({ ok: Boolean(latest.chain_ok && !latest.tamper_alert), today: latest });
  });

  // -------------------------------------------------------------------------
  // Time Machine Clock (ADMIN-ONLY global virtual clock, bounded +/- 10 yrs!)
  // -------------------------------------------------------------------------
  router.get('/timemachine/clock', (_req, res) => {
    return res.json({ ok: true, clock: clock.getState() });
  });

  router.post('/timemachine/advance', writeLimiter, requireRole('admin'), (req, res) => {
    try {
      const hasHours = req.body?.hours !== undefined && req.body?.hours !== null && req.body?.hours !== '';
      const hasMs = req.body?.ms !== undefined && req.body?.ms !== null && req.body?.ms !== '';
      const ms = hasHours ? Number(req.body.hours) * 3600 * 1000 : hasMs ? Number(req.body.ms) : 0;
      const state = clock.advanceMs(ms);
      const sweep = runEscalationSweep(clock.nowDate());
      return res.json({ ok: true, clock: state, sweep });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/timemachine/advance');
    }
  });

  router.post('/timemachine/reset', writeLimiter, requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, clock: clock.reset() });
  });

  // Simulates a full 7-day lifecycle (delays | transfers | lies_fixed) for one case (admin only since it shifts global clock)
  router.post('/timemachine/step', writeLimiter, requireRole('admin'), (req, res) => {
    try {
      const caseId = String(req.body?.case_id || '').trim();
      const behavior = ['delays', 'transfers', 'lies_fixed'].includes(req.body?.behavior)
        ? req.body.behavior
        : 'lies_fixed';
      const day = Math.max(0, Math.min(7, Number(req.body?.day) || 0));

      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === caseId || c.ticket_code === caseId);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }

      // Advance virtual clock by 24h on each step
      if (day > 0) clock.advanceMs(24 * 3600 * 1000);
      let action = 'no_change';

      if (day === 1 && caseRow.status === 'drafted') {
        transitionCaseStatus(store, {
          caseRow, toStatus: 'filed', actor: req.user, bypassRole: true,
          eventType: 'timemachine_filed', details: { day, simulated: true }
        });
        action = 'filed';
      } else if (day === 2 && behavior === 'transfers' && caseRow.status === 'filed') {
        transitionCaseStatus(store, {
          caseRow, toStatus: 'acknowledged', actor: null, bypassRole: true,
          eventType: 'department_reply', details: { day, simulated: true, reply_label: 'transferred', message: 'Simulated dept transferred case to another office.' }
        });
        action = 'transferred';
      } else if (day === 3 && behavior === 'lies_fixed' && (caseRow.status === 'filed' || caseRow.status === 'acknowledged')) {
        transitionCaseStatus(store, {
          caseRow, toStatus: 'claimed_fixed', actor: null, bypassRole: true,
          eventType: 'department_reply', details: { day, simulated: true, reply_label: 'claimed_fixed', message: 'Simulated dept falsely claimed issue fixed without proof.' }
        });
        action = 'claimed_fixed_unverified';
      } else if (day === 4 && behavior === 'lies_fixed' && caseRow.status === 'claimed_fixed') {
        transitionCaseStatus(store, {
          caseRow, toStatus: 'reopened', actor: req.user, bypassRole: true,
          eventType: 'reopened_with_evidence', details: { day, simulated: true, note: 'Resident photo proved issue still unresolved.' }
        });
        action = 'reopened';
      }

      saveStore(store);
      const sweep = runEscalationSweep(clock.nowDate());
      const freshStore = loadStore();
      const updated = freshStore.cases.find((c) => c.id === caseRow.id);
      return res.json({
        ok: true,
        day,
        behavior,
        action,
        clock: clock.getState(),
        sweep_escalated: sweep.escalated_count,
        case: sanitizeCaseForResponse(freshStore, updated)
      });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/timemachine/step');
    }
  });

  // Admin-only live security & anti-cheat dashboard snapshot (never exposes secrets)
  router.get('/admin/security-status', requireRole('admin'), (_req, res) => {
    return res.json(getSecuritySnapshot());
  });

  // -------------------------------------------------------------------------
  // Agreed API #1: POST /api/reports
  // Race-proof merging (per-category lock + 250m nearby search) + AI-outage safe!
  // -------------------------------------------------------------------------
  router.post('/reports', writeLimiter, requireAuth, parseOptionalMedia, async (req, res) => {
    let savedPhotoPath = null;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const descriptionRaw = asTrimmedString(body.description || body.text);
      const hasAudio = Boolean(req.audioFile);
      const description = descriptionRaw || (hasAudio ? 'Voice note saved for transcription (AI outage fallback)' : '');
      const locationLabel = asTrimmedString(body.location_label || body.location).slice(0, 240);
      const rawArea = asTrimmedString(body.area_key || locationLabel.split(',')[0]);
      const areaKey = deriveCoarseAreaKey(rawArea);
      const languageCode = asTrimmedString(body.language_code, 'en-IN').slice(0, 16);
      const attachToCaseId = asTrimmedString(body.case_id) || null;
      const latParsed = parseOptionalCoord(body.lat);
      const lngParsed = parseOptionalCoord(body.lng);

      if (!hasAudio && (!descriptionRaw || descriptionRaw.length < 5)) {
        return res.status(400).json({ error: 'Provide a voice note or description of at least 5 characters.' });
      }
      const spamCheck = checkDuplicateReportSpam(req, req.user?.id, description, locationLabel);
      if (spamCheck.isSpam) {
        res.set('Retry-After', String(spamCheck.retrySec));
        return res.status(429).json({
          error: `Duplicate report detected. Please wait ${spamCheck.retrySec}s before resubmitting identical text.`
        });
      }
      if (description.length > 4000) {
        return res.status(400).json({ error: 'description exceeds 4000 character limit.' });
      }
      if (latParsed.provided !== lngParsed.provided) {
        return res.status(400).json({ error: 'Provide both lat and lng together, or omit both.' });
      }
      const lat = latParsed.value;
      const lng = lngParsed.value;
      if ((lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
          (lng !== null && (!Number.isFinite(lng) || lng < -180 || lng > 180))) {
        return res.status(400).json({ error: 'Invalid latitude or longitude.' });
      }

      // Restrict due_at override strictly to admin or explicit test seam
      let dueAtOverride = null;
      if (body.due_at !== undefined && body.due_at !== null && body.due_at !== '') {
        if (req.user.role === 'admin' || process.env.ALLOW_TEST_DUE_AT === '1') {
          if (typeof body.due_at !== 'string') {
            return res.status(400).json({ error: 'due_at must be an ISO-8601 string.' });
          }
          dueAtOverride = new Date(body.due_at);
          if (Number.isNaN(dueAtOverride.getTime())) {
            return res.status(400).json({ error: 'Invalid due_at timestamp.' });
          }
        }
      }

      // Deterministic classification (works 100% offline with zero AI; never let LLM mutate DB status)
      const requestedDept = asTrimmedString(body.department);
      const classified = departmentById.has(requestedDept)
        ? { department: departmentById.get(requestedDept), confidence: 1.0 }
        : classifyByKeywords(description);
      const dept = classified.department || routingRules.departments[0];
      const category = String(req.body?.category || dept.short_name).trim().slice(0, 120);
      const hazard = detectHazard(description);
      // Citizens cannot spoof public hazards on non-hazard reports; server derives is_hazard
      const isHazard = Boolean(hazard);

      // Optional photo validation/stripping outside lock (never writes orphan file before auth/404 checks)
      let sanitizedPhoto = null;
      if (req.file) sanitizedPhoto = validateAndSanitizePhoto(req.file);

      // Race-proof critical section: serialized by category + department (mirrors pg_advisory_xact_lock!)
      const lockKey = `${category.toLowerCase()}|${dept.id}`;
      const result = await withCategoryLock(lockKey, async () => {
        const store = loadStore();
        let photoRecord = null;
        let isReusedPhoto = false;
        if (sanitizedPhoto) {
          isReusedPhoto = isPhotoHashReused(store, sanitizedPhoto.sha256Hash);
          const saved = savePrivatePhoto(sanitizedPhoto);
          savedPhotoPath = saved.storagePath;
          photoRecord = {
            id: crypto.randomUUID(),
            case_id: null,
            uploaded_by: req.user.id,
            storage_path: saved.storagePath,
            mime_type: sanitizedPhoto.mimeType,
            size_bytes: sanitizedPhoto.sizeBytes,
            sha256_hash: sanitizedPhoto.sha256Hash,
            kind: 'initial',
            is_reused: isReusedPhoto,
            metadata_stripped: sanitizedPhoto.metadataStripped,
            created_at: clock.nowIso()
          };
        }
        let caseRow = null;
        let attachedToExisting = false;
        const mergeNearby = body.merge_nearby !== 'false' && body.merge_nearby !== false;

        if (attachToCaseId) {
          const existing = store.cases.find((c) => c.id === attachToCaseId);
          if (!existing) { const e = new Error('Target case_id not found.'); e.statusCode = 404; throw e; }
          if (!isUserCaseParty(store, req.user, existing)) {
            const e = new Error('Cannot attach a report to another user’s private case.'); e.statusCode = 403; throw e;
          }
          if (existing.status === 'verified_fixed') {
            const e = new Error('Cannot attach a report to a closed verified_fixed case.'); e.statusCode = 409; throw e;
          }
          caseRow = existing;
          attachedToExisting = true;
        } else if (mergeNearby && lat !== null && lng !== null) {
          // Race-proof merge scoped STRICTLY to caller's own/reported cases (prevents cross-user private leak!)
          const nearby = findNearbyOpenCase(store, {
            lat,
            lng,
            department: dept.id,
            category,
            radiusMeters: 250,
            filterFn: (c) => c.owner_id === req.user.id || store.reports.some((r) => r.case_id === c.id && r.user_id === req.user.id)
          });
          if (nearby) {
            caseRow = nearby.caseRow;
            attachedToExisting = true;
          }
        }

        const now = clock.nowDate();
        let caseCreatedEvent = null;
        if (!caseRow) {
          const slaHours = Number(dept.sla_hours) || 72;
          const dueAt = dueAtOverride || new Date(now.getTime() + slaHours * 3600 * 1000);
          const urgencyRaw = asTrimmedString(body.urgency).toLowerCase();
          const urgency = ['low', 'medium', 'high'].includes(urgencyRaw)
            ? urgencyRaw
            : (isHazard ? 'high' : slaHours <= 24 ? 'high' : 'medium');

          caseRow = {
            id: crypto.randomUUID(),
            ticket_code: generateTicketCode(),
            owner_id: req.user.id,
            title: String(req.body?.title || description.slice(0, 80)).trim().slice(0, 140),
            category,
            department: dept.id,
            department_name: `${dept.short_name} (Simulated)`,
            urgency,
            status: 'drafted',
            is_hazard: isHazard,
            is_simulated: true,
            lat,
            lng,
            location_label: locationLabel || 'Location not specified',
            area_key: areaKey,
            sla_hours: slaHours,
            due_at: dueAt.toISOString(),
            auto_escalated_at: null,
            escalation_target: `${dept.escalation_target} (Simulated)`,
            english_letter: String(req.body?.english_letter || '').slice(0, 10000),
            regional_summary: String(req.body?.regional_summary || '').slice(0, 4000),
            rule_version: ruleVersion,
            rule_source: ruleSource,
            ai_suggestion: req.body?.ai_suggestion || null,
            code_decision: {
              department: dept.id,
              category,
              sla_hours: slaHours,
              urgency,
              is_hazard: isHazard,
              routing_source: req.body?.ai_suggestion ? 'ai_validated_by_rules' : 'keyword_fallback',
              reason: isHazard ? 'Emergency keyword safety override (no AI needed).' : `Matched ${ruleSource}@${ruleVersion}.`
            },
            created_at: now.toISOString(),
            updated_at: now.toISOString()
          };
          store.cases.unshift(caseRow);
          caseCreatedEvent = appendCaseEvent(store, {
            caseId: caseRow.id,
            actorId: req.user.id,
            eventType: 'case_created',
            fromStatus: null,
            toStatus: 'drafted',
            details: { department: dept.id, category, is_hazard: isHazard, rule_version: ruleVersion }
          });
        }

        const report = {
          id: crypto.randomUUID(),
          case_id: caseRow.id,
          user_id: req.user.id,
          description,
          language_code: languageCode,
          photo_id: photoRecord?.id || null,
          photo_path: photoRecord?.storage_path || null,
          photo_hash: photoRecord?.sha256_hash || null,
          is_reused_photo: isReusedPhoto,
          created_at: now.toISOString()
        };
        store.reports.push(report);

        if (photoRecord) {
          photoRecord.case_id = caseRow.id;
          store.evidence_photos.push(photoRecord);
        }

        // Save voice note safely for later transcription when submitted via /api/reports
        let pendingVoice = null;
        if (hasAudio) {
          pendingVoice = savePendingVoiceNote(req.audioFile, {
            language_code: languageCode,
            location_label: locationLabel,
            user_id: req.user.id,
            case_id: caseRow.id,
            outage_reason: 'queued_for_transcription'
          });
          if (!Array.isArray(store.pending_voice_notes)) store.pending_voice_notes = [];
          store.pending_voice_notes.push(pendingVoice);
        }

        const reportEvent = appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: attachedToExisting ? 'report_attached' : 'report_created',
          fromStatus: caseRow.status,
          toStatus: caseRow.status,
          details: { report_id: report.id, has_photo: Boolean(photoRecord), has_voice_saved: Boolean(pendingVoice) }
        });
        saveStore(store);
        savedPhotoPath = null; // committed; do not delete on post-save error

        // Mirror to Supabase Postgres + Private Storage when configured (non-blocking)
        if (isSupabaseConfigured()) {
          syncProfileToSupabase(req.user)
            .then(() => syncCaseToSupabase(caseRow))
            .then(() => syncReportToSupabase(report))
            .then(() => (caseCreatedEvent ? syncCaseEventToSupabase(caseCreatedEvent) : null))
            .then(() => syncCaseEventToSupabase(reportEvent))
            .then(() => (photoRecord && sanitizedPhoto ? uploadEvidenceToSupabase(photoRecord, sanitizedPhoto.buffer) : null))
            .catch(() => {});
        }

        return {
          attachedToExisting,
          report,
          photoRecord,
          pendingVoice,
          caseView: sanitizeCaseForResponse(store, caseRow)
        };
      });
      return res.status(201).json({
        ok: true,
        attached_to_existing: result.attachedToExisting,
        routing_source: result.caseView.code_decision?.routing_source || 'keyword_fallback',
        ai_outage_saved: Boolean(result.pendingVoice && !process.env.SARVAM_API_KEY),
        voice_note_saved: Boolean(result.pendingVoice),
        pending_voice: result.pendingVoice ? {
          id: result.pendingVoice.id,
          mime_type: result.pendingVoice.mime_type,
          size_bytes: result.pendingVoice.size_bytes,
          status: result.pendingVoice.status
        } : null,
        safety_alert: hazard,
        case: result.caseView,
        report: (() => {
          const { photo_path: _omit, ...safe } = result.report;
          return { ...safe, photo_url: result.photoRecord ? `/api/evidence/${result.photoRecord.id}` : null };
        })(),
        photo: result.photoRecord
          ? {
              id: result.photoRecord.id,
              sha256_hash: result.photoRecord.sha256_hash,
              is_reused: result.photoRecord.is_reused,
              metadata_stripped: result.photoRecord.metadata_stripped,
              size_bytes: result.photoRecord.size_bytes,
              url: `/api/evidence/${result.photoRecord.id}`
            }
          : null
      });
    } catch (err) {
      if (savedPhotoPath) deletePrivatePhoto(savedPhotoPath);
      return handleRouteError(res, err, 'POST /api/reports');
    }
  });

  // List caller-visible cases with bounded pagination (hydrates from Supabase SQL when configured)
  router.get('/cases', requireAuth, async (req, res) => {
    const store = loadStore();
    if (isSupabaseConfigured()) {
      const remoteBundle = await fetchCasesForUserFromSupabase(req.user, { limit: 200 });
      if (remoteBundle) mergeRemoteBundleIntoStore(store, remoteBundle);
    }

    const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : null;
    if (statusFilter && statusFilter !== 'all' && !VALID_STATUSES.has(statusFilter)) {
      return res.status(400).json({ error: 'Invalid status filter.' });
    }
    const deptFilter = typeof req.query.department === 'string' ? req.query.department.trim().toLowerCase() : null;
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    const matched = store.cases
      .filter((c) => isUserCaseParty(store, req.user, c))
      .filter((c) => !statusFilter || statusFilter === 'all' || c.status === statusFilter)
      .filter((c) => !deptFilter || deptFilter === 'all' || c.department === deptFilter);

    const visible = matched.slice(offset, offset + limit).map((c) => ({
      ...sanitizeCaseForResponse(store, c),
      allowed_next_statuses: getAllowedNextStatuses(c.status)
    }));
    return res.json({ ok: true, count: visible.length, total: matched.length, cases: visible });
  });

  // Agreed API #2: GET /api/cases/:id
  router.get('/cases/:id', requireAuth, async (req, res) => {
    const store = loadStore();
    let caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
    if (!caseRow && isSupabaseConfigured()) {
      const remoteBundle = await fetchCaseByIdFromSupabase(req.params.id);
      if (remoteBundle) {
        mergeRemoteBundleIntoStore(store, remoteBundle);
        caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      }
    }
    if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
    if (!isUserCaseParty(store, req.user, caseRow)) {
      return res.status(403).json({ error: 'Forbidden: you do not have access to this private case.' });
    }
    return res.json({
      ok: true,
      case: {
        ...sanitizeCaseForResponse(store, caseRow),
        allowed_next_statuses: getAllowedNextStatuses(caseRow.status)
      }
    });
  });

  // "Why did this happen?" explanation endpoint
  router.get('/cases/:id/why', requireAuth, (req, res) => {
    const store = loadStore();
    const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
    if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
    if (!isUserCaseParty(store, req.user, caseRow)) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const events = store.case_events.filter((e) => e.case_id === caseRow.id);
    const lastEvent = events.length ? events[events.length - 1] : null;
    return res.json({
      ok: true,
      case_id: caseRow.id,
      ticket_code: caseRow.ticket_code,
      rule_version: caseRow.rule_version || ruleVersion,
      rule_source: caseRow.rule_source || ruleSource,
      ai_suggestion: caseRow.ai_suggestion || null,
      code_decision: caseRow.code_decision || {
        department: caseRow.department,
        category: caseRow.category,
        sla_hours: caseRow.sla_hours,
        status: caseRow.status,
        is_hazard: caseRow.is_hazard
      },
      latest_event_hash: lastEvent?.event_hash || 'GENESIS',
      chain_ok: verifyEventChain(store).ok,
      event_count: events.length
    });
  });

  // Replay old cases against a proposed new rule before switching!
  router.post('/rules/replay', requireAuth, (req, res) => {
    const store = loadStore();
    const proposedSla = req.body?.sla_overrides && typeof req.body.sla_overrides === 'object' ? req.body.sla_overrides : {};
    const extraHazardKeywords = Array.isArray(req.body?.extra_hazard_keywords)
      ? req.body.extra_hazard_keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
      : [];
    const proposedVersion = String(req.body?.rule_version || `${ruleVersion}-candidate`).slice(0, 32);

    const visible = store.cases.filter((c) => isUserCaseParty(store, req.user, c));
    const diffs = [];
    for (const c of visible) {
      const currentSla = Number(c.sla_hours) || 72;
      const nextSla = proposedSla[c.department] !== undefined ? Number(proposedSla[c.department]) : currentSla;
      const text = `${c.title} ${c.category} ${store.reports.filter((r) => r.case_id === c.id).map((r) => r.description).join(' ')}`.toLowerCase();
      const wouldBeHazard = Boolean(c.is_hazard) || extraHazardKeywords.some((kw) => text.includes(kw));
      if (nextSla !== currentSla || wouldBeHazard !== Boolean(c.is_hazard)) {
        diffs.push({
          case_id: c.id,
          ticket_code: c.ticket_code,
          department: c.department,
          changes: {
            ...(nextSla !== currentSla ? { sla_hours: { from: currentSla, to: nextSla } } : {}),
            ...(wouldBeHazard !== Boolean(c.is_hazard) ? { is_hazard: { from: Boolean(c.is_hazard), to: wouldBeHazard } } : {})
          }
        });
      }
    }
    return res.json({
      ok: true,
      current_rule_version: ruleVersion,
      proposed_rule_version: proposedVersion,
      replayed_count: visible.length,
      changed_count: diffs.length,
      diffs
    });
  });

  // Explicit state-machine transition endpoint
  router.post('/cases/:id/transition', writeLimiter, requireAuth, (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const toStatus = asTrimmedString(req.body.to_status).toLowerCase();
      const note = asTrimmedString(req.body.note).slice(0, 500);
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden: you do not have access to this case.' });
      }
      const { event } = transitionCaseStatus(store, {
        caseRow, toStatus, actor: req.user, eventType: 'status_changed', details: { note, actor_role: req.user.role }
      });
      saveStore(store);
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => syncCaseEventToSupabase(event))
          .catch(() => {});
      }
      return res.json({ ok: true, event, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/transition');
    }
  });

  // Injection-resistant reply preview (authorized, rate-limited, never mutates case!)
  router.post('/cases/:id/replies/analyze', writeLimiter, requireAuth, async (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
      const message = asTrimmedString(req.body?.message).slice(0, 4000);
      if (!message) return res.status(400).json({ error: 'Reply message is required.' });
      const analysis = await analyzeDepartmentReply(message, { callModelFn: callReplyModel });
      return res.json({ ok: true, analysis });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/replies/analyze');
    }
  });

  // Agreed API #3: POST /api/cases/:id/replies (injection-resistant, zero tools, never closes!)
  router.post('/cases/:id/replies', writeLimiter, requireRole('officer', 'admin'), async (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const requestedLabel = typeof req.body.reply_label === 'string' && req.body.reply_label.trim()
        ? req.body.reply_label.trim().toLowerCase()
        : null;
      if (typeof req.body.message !== 'string' || req.body.message.trim().length < 3 || req.body.message.length > 2000) {
        return res.status(400).json({ error: 'Reply message must be a string between 3 and 2000 characters.' });
      }
      const message = req.body.message.trim();
      const isSimulated = req.body.is_simulated !== false && req.body.is_simulated !== 'false';

      const analysis = await analyzeDepartmentReply(message, {
        callModelFn: callReplyModel,
        requestedLabel
      });

      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });

      const reply = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        actor_id: req.user.id,
        actor_role: req.user.role,
        reply_label: analysis.label,
        injection_detected: analysis.injection_detected,
        analysis_source: analysis.source,
        message: message.slice(0, 2000),
        is_simulated: isSimulated,
        approved_by: req.user.id,
        created_at: clock.nowIso()
      };
      store.department_replies.push(reply);

      const targetStatus = Object.prototype.hasOwnProperty.call(REPLY_TO_STATUS, analysis.label)
        ? REPLY_TO_STATUS[analysis.label]
        : null;

      // Prompt injections & 'unclear' replies NEVER change case status or close the case!
      // Also never let an 'acknowledged' reply downgrade escalated/reopened cases.
      const shouldTransition = !analysis.injection_detected && targetStatus && caseRow.status !== targetStatus &&
        !(targetStatus === 'acknowledged' && (caseRow.status === 'escalated' || caseRow.status === 'reopened'));
      let replyEvent;
      if (shouldTransition) {
        ({ event: replyEvent } = transitionCaseStatus(store, {
          caseRow,
          toStatus: targetStatus,
          actor: req.user,
          eventType: 'department_reply',
          details: { reply_id: reply.id, reply_label: analysis.label, is_simulated: isSimulated }
        }));
      } else {
        replyEvent = appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: analysis.injection_detected ? 'prompt_injection_blocked' : 'department_reply',
          fromStatus: caseRow.status,
          toStatus: caseRow.status,
          details: { reply_id: reply.id, reply_label: analysis.label, injection_detected: analysis.injection_detected, is_simulated: isSimulated }
        });
      }

      saveStore(store);
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => syncReplyToSupabase(reply))
          .then(() => syncCaseEventToSupabase(replyEvent))
          .catch(() => {});
      }
      const { actor_id: _a, approved_by: _b, actor_role: _r, ...safeReply } = reply;
      return res.status(201).json({ ok: true, reply: safeReply, analysis, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/replies');
    }
  });

  // Authorize case access BEFORE buffering up to 5 MB photo upload
  function authorizeCaseForUpload(req, res, next) {
    const store = loadStore();
    const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
    if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
    if (!isUserCaseParty(store, req.user, caseRow)) {
      return res.status(403).json({ error: 'Forbidden: you do not have access to this case.' });
    }
    return next();
  }

  // Agreed API #4: POST /api/cases/:id/evidence
  router.post('/cases/:id/evidence', writeLimiter, requireAuth, authorizeCaseForUpload, parseOptionalMedia, (req, res) => {
    let savedPhotoPath = null;
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden: you do not have access to this case.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Image file field "photo" is required.' });
      }

      const body = isPlainObject(req.body) ? req.body : {};
      const kindRaw = asTrimmedString(body.kind, 'follow_up').toLowerCase();
      if (!['initial', 'follow_up', 'closure_claim'].includes(kindRaw)) {
        return res.status(400).json({ error: 'kind must be initial, follow_up, or closure_claim.' });
      }
      if (kindRaw === 'closure_claim' && req.user.role !== 'officer' && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Only officers or admins can upload closure_claim photos.' });
      }
      const stillUnresolved = body.still_unresolved === true || body.still_unresolved === 'true';

      const sanitized = validateAndSanitizePhoto(req.file);
      const isReused = isPhotoHashReused(store, sanitized.sha256Hash);
      const saved = savePrivatePhoto(sanitized);
      savedPhotoPath = saved.storagePath;

      const photoRecord = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        uploaded_by: req.user.id,
        storage_path: saved.storagePath,
        mime_type: sanitized.mimeType,
        size_bytes: sanitized.sizeBytes,
        sha256_hash: sanitized.sha256Hash,
        kind: kindRaw,
        is_reused: isReused,
        metadata_stripped: sanitized.metadataStripped,
        created_at: clock.nowIso()
      };
      store.evidence_photos.push(photoRecord);

      const evUploadEvent = appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: isReused ? 'reused_photo_flagged' : 'evidence_uploaded',
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: {
          evidence_id: photoRecord.id,
          kind: kindRaw,
          sha256_hash: sanitized.sha256Hash,
          is_reused: isReused,
          metadata_stripped: sanitized.metadataStripped
        }
      });

      let reopened = false;
      let reopenEvent = null;
      if (stillUnresolved && caseRow.status === 'claimed_fixed') {
        ({ event: reopenEvent } = transitionCaseStatus(store, {
          caseRow,
          toStatus: 'reopened',
          actor: req.user,
          eventType: 'reopened_with_evidence',
          details: { evidence_id: photoRecord.id, note: asTrimmedString(body.note, 'Problem remains').slice(0, 300) }
        }));
        reopened = true;
      }

      saveStore(store);
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => uploadEvidenceToSupabase(photoRecord, sanitized.buffer))
          .then(() => syncCaseEventToSupabase(evUploadEvent))
          .then(() => (reopenEvent ? syncCaseEventToSupabase(reopenEvent) : null))
          .catch(() => {});
      }
      return res.status(201).json({
        ok: true,
        reopened,
        evidence: {
          id: photoRecord.id, case_id: photoRecord.case_id, mime_type: photoRecord.mime_type,
          size_bytes: photoRecord.size_bytes, sha256_hash: photoRecord.sha256_hash, kind: photoRecord.kind,
          is_reused: photoRecord.is_reused, metadata_stripped: photoRecord.metadata_stripped,
          url: `/api/evidence/${photoRecord.id}`, created_at: photoRecord.created_at
        },
        case: sanitizeCaseForResponse(store, caseRow)
      });
    } catch (err) {
      if (savedPhotoPath) deletePrivatePhoto(savedPhotoPath);
      return handleRouteError(res, err, 'POST /api/cases/:id/evidence');
    }
  });

  // Private authenticated photo download (falls back to Supabase Private Storage if uploaded on another laptop)
  router.get('/evidence/:id', requireAuth, async (req, res) => {
    const store = loadStore();
    let photo = store.evidence_photos.find((e) => e.id === req.params.id);
    if (!photo && isSupabaseConfigured()) {
      const remoteMeta = await fetchEvidenceMetaFromSupabase(req.params.id);
      if (remoteMeta) {
        const remoteBundle = await fetchCaseByIdFromSupabase(remoteMeta.case_id);
        if (remoteBundle) mergeRemoteBundleIntoStore(store, remoteBundle);
        photo = store.evidence_photos.find((e) => e.id === req.params.id) || remoteMeta;
      }
    }
    if (!photo) return res.status(404).json({ error: 'Evidence photo not found.' });
    const caseRow = store.cases.find((c) => c.id === photo.case_id);
    if (!caseRow || !isUserCaseParty(store, req.user, caseRow)) {
      return res.status(403).json({ error: 'Forbidden: private evidence photo.' });
    }
    let bytes = readPrivatePhoto(photo.storage_path);
    if (!bytes && isSupabaseConfigured() && photo.storage_path) {
      bytes = await downloadEvidenceFromSupabase(photo.storage_path);
    }
    if (!bytes) return res.status(404).json({ error: 'Stored image file missing.' });
    res.set('Content-Type', photo.mime_type);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(bytes);
  });

  // Manual escalation (owner/staff; saves state BEFORE queuing idempotent test email)
  router.post('/cases/:id/escalate', writeLimiter, requireAuth, (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
      const reason = isPlainObject(req.body) ? asTrimmedString(req.body.reason, 'Citizen escalated case').slice(0, 300) : 'Citizen escalated case';
      const { event } = transitionCaseStatus(store, {
        caseRow, toStatus: 'escalated', actor: req.user,
        bypassRole: req.user.id === caseRow.owner_id,
        eventType: 'manual_escalation',
        details: { reason }
      });
      saveStore(store);
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => syncCaseEventToSupabase(event))
          .catch(() => {});
      }

      const emailRecord = queueTestEmail({
        caseId: caseRow.id,
        idempotencyKey: `manual-escalate:${caseRow.id}:${caseRow.due_at || 'nodue'}`,
        recipient: process.env.TEST_ESCALATION_EMAIL || 'escalations@example.com',
        subject: `[TEST] Escalation: ${caseRow.ticket_code} (${caseRow.department})`,
        body: `Case ${caseRow.ticket_code} escalated manually. Reason: ${reason}`
      });
      return res.json({
        ok: true,
        event,
        email_status: emailRecord.status,
        case: sanitizeCaseForResponse(store, caseRow)
      });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/escalate');
    }
  });

  // Supabase health/connectivity status (safe metadata only — never leaks keys)
  router.get('/supabase/status', async (_req, res) => {
    const authConfigured = isSupabaseAuthConfigured();
    if (!isSupabaseConfigured()) {
      return res.json({
        configured: false,
        auth_configured: authConfigured,
        connected: false,
        project_host: getSupabaseHost(),
        mode: authConfigured ? 'supabase_auth_only' : 'local_json_store'
      });
    }
    const status = await verifySupabaseConnection();
    return res.json({
      configured: true,
      auth_configured: status.auth_configured,
      connected: status.connected,
      schema_ready: status.schema_ready,
      profiles_ready: status.profiles_ready,
      bucket_exists: status.bucket_exists,
      bucket_is_private: status.bucket_is_private,
      project_host: status.project_host,
      mode: status.mode
    });
  });

  // Agreed API #5: GET /api/hazards (coarse area_key only — no location_label oracle!)
  router.get('/hazards', (req, res) => {
    const store = loadStore();
    const area = typeof req.query.area === 'string' ? req.query.area.trim().toLowerCase() : '';
    const latParsed = parseOptionalCoord(req.query.lat);
    const lngParsed = parseOptionalCoord(req.query.lng);
    if (latParsed.provided !== lngParsed.provided) {
      return res.status(400).json({ error: 'Provide both lat and lng query parameters together.' });
    }
    if (latParsed.provided && (!Number.isFinite(latParsed.value) || latParsed.value < -90 || latParsed.value > 90 ||
        !Number.isFinite(lngParsed.value) || lngParsed.value < -180 || lngParsed.value > 180)) {
      return res.status(400).json({ error: 'Invalid lat/lng query parameters.' });
    }
    const radiusRaw = req.query.radius_km !== undefined ? Number(req.query.radius_km) : 5;
    if (!Number.isFinite(radiusRaw) || radiusRaw <= 0) {
      return res.status(400).json({ error: 'radius_km must be a positive number.' });
    }
    const radiusKm = Math.max(0.5, Math.min(50, radiusRaw));
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 100));

    const hazards = store.cases
      .filter((c) => c.is_hazard && c.status !== 'verified_fixed')
      .filter((c) => !area || deriveCoarseAreaKey(c.area_key).includes(area))
      .filter((c) => {
        if (latParsed.provided) {
          if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return false;
          return haversineMeters({ lat: latParsed.value, lng: lngParsed.value }, { lat: c.lat, lng: c.lng }) <= radiusKm * 1000;
        }
        return true;
      })
      .slice(0, limit)
      .map(sanitizeCaseForPublicHazard);

    return res.json({
      ok: true,
      count: hazards.length,
      safety_notice: 'Stay away from live wires, fire, or open manholes. Call 112 (Emergency) or 1912 (Power Faults).',
      hazards
    });
  });

  // =========================================================================
  // 5 ADVANCED CIVIC-TECH MODULES
  // =========================================================================

  // 1) 3D Damage Scan (COLMAP/VGGT GPU pipeline + point-cloud volume & before/after compare)
  const scanUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_VIDEO_BYTES + 1024 }
  });

  function parseOptionalScanVideo(req, res, next) {
    scanUpload.single('video')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `Scan video exceeds ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024))} MB limit.` });
      }
      return res.status(400).json({ error: err.message || 'Invalid scan upload.' });
    });
  }

  router.get('/cases/:id/scans', requireAuth, (req, res) => {
    const store = loadStore();
    const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
    if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
    if (!isUserCaseParty(store, req.user, caseRow)) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    const scans = (store.damage_scans || []).filter((s) => s.case_id === caseRow.id);
    return res.json({
      ok: true,
      colmap_available: hasColmap(),
      reference_objects: REFERENCE_OBJECTS_MM,
      requirements: 'Dense video-to-3D reconstruction requires a GPU worker running COLMAP (or VGGT) plus a known-size reference object in frame.',
      scans
    });
  });

  router.post('/cases/:id/scan', requireAuth, writeLimiter, parseOptionalScanVideo, (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }

      const stage = ['before', 'after'].includes(String(req.body?.stage || '').toLowerCase())
        ? String(req.body.stage).toLowerCase()
        : 'before';
      const kind = String(req.body?.kind || '').toLowerCase() === 'garbage_pile' ? 'garbage_pile' : 'pothole';
      const refKey = String(req.body?.reference_object || 'coin_10rs').trim();
      const refObj = REFERENCE_OBJECTS_MM[refKey];
      if (!refObj) {
        return res.status(400).json({
          error: `Unknown reference_object "${refKey}". Allowed: ${Object.keys(REFERENCE_OBJECTS_MM).join(', ')}.`
        });
      }
      const scaleFactor = Number(req.body?.scale_factor) > 0 ? Number(req.body.scale_factor) : 1.0;

      let meshPoints = null;
      if (req.body?.mesh_points !== undefined && req.body?.mesh_points !== null && req.body?.mesh_points !== '') {
        try {
          meshPoints = typeof req.body.mesh_points === 'string'
            ? JSON.parse(req.body.mesh_points)
            : req.body.mesh_points;
        } catch {
          return res.status(400).json({ error: 'mesh_points must be valid JSON array of [x,y,z] points.' });
        }
      }

      const savedVideo = req.file ? saveScanVideo(req.file) : null;
      if (!savedVideo && !Array.isArray(meshPoints)) {
        return res.status(400).json({ error: 'Upload a short footpath "video" file or supply "mesh_points" [[x,y,z], ...].' });
      }

      const metrics = Array.isArray(meshPoints) ? analyzePointCloud(meshPoints, { kind, scaleFactor }) : null;
      const colmapReady = hasColmap();
      const clientSuppliedMesh = Array.isArray(meshPoints);
      const engine = metrics
        ? (String(req.body?.engine || '').toLowerCase() === 'colmap_gpu' && colmapReady ? 'colmap_gpu' : 'pointcloud_analyzer_unverified_mesh')
        : (colmapReady ? 'colmap_gpu_ready' : 'queued_gpu_worker');
      const status = metrics ? 'completed' : 'queued_gpu_worker';

      const scan = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        uploaded_by: req.user.id,
        stage,
        kind,
        reference_object: refKey,
        reference_label: refObj.label,
        reference_width_mm: refObj.width_mm,
        scale_factor: scaleFactor,
        client_supplied_mesh: clientSuppliedMesh,
        video: savedVideo,
        status,
        engine,
        colmap_available: colmapReady,
        metrics,
        created_at: clock.nowIso()
      };

      if (!Array.isArray(store.damage_scans)) store.damage_scans = [];
      store.damage_scans.push(scan);
      appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: 'damage_scan_recorded',
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: {
          scan_id: scan.id,
          stage,
          kind,
          status,
          engine,
          volume_liters: metrics?.volume_liters ?? null,
          max_depth_or_height_cm: metrics?.max_depth_or_height_cm ?? null
        }
      });
      saveStore(store);

      return res.status(201).json({
        ok: true,
        scan,
        note: status === 'queued_gpu_worker'
          ? 'Video saved securely. Dense video-to-3D reconstruction requires a GPU worker running scripts/colmap_scan.sh (or VGGT) with a known reference object in frame.'
          : '3D point cloud analyzed with metric reference calibration.'
      });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/scan');
    }
  });

  router.post('/cases/:id/scan/compare', requireAuth, writeLimiter, (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
      const beforeId = String(req.body?.before_scan_id || '').trim();
      const afterId = String(req.body?.after_scan_id || '').trim();
      const scans = store.damage_scans || [];
      const beforeScan = scans.find((s) => s.id === beforeId && s.case_id === caseRow.id);
      const afterScan = scans.find((s) => s.id === afterId && s.case_id === caseRow.id);
      if (!beforeScan || !afterScan) {
        return res.status(404).json({ error: 'Both before_scan_id and after_scan_id must exist on this case.' });
      }
      if (!beforeScan.metrics || !afterScan.metrics) {
        return res.status(409).json({ error: 'Both scans must have completed 3D metrics before comparing.' });
      }

      const comparison = compareScans(beforeScan, afterScan);
      appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: comparison.fake_repair_flag ? 'scan_fake_repair_flagged' : 'scan_repair_confirmed',
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: {
          before_scan_id: beforeId,
          after_scan_id: afterId,
          volume_reduction_pct: comparison.volume_reduction_pct,
          depth_reduction_pct: comparison.depth_reduction_pct,
          verdict: comparison.verdict
        }
      });
      saveStore(store);
      return res.json({ ok: true, comparison });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/scan/compare');
    }
  });

  // 2) Ghost Camera (overlay reference + OpenCV ORB/RANSAC spot matcher; honest unavailability when missing)
  router.post('/cases/:id/ghost-match', writeLimiter, requireAuth, parseOptionalMedia, async (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Uploaded image field "photo" is required.' });
      }

      const origPhoto = store.evidence_photos.find((e) => e.case_id === caseRow.id && e.kind === 'initial')
        || store.evidence_photos.find((e) => e.case_id === caseRow.id);
      if (!origPhoto) {
        return res.status(404).json({ error: 'No original reference photo exists for this case yet.' });
      }
      const origBytes = readPrivatePhoto(origPhoto.storage_path);
      if (!origBytes) {
        return res.status(404).json({ error: 'Original reference photo bytes missing from storage.' });
      }

      // Strip EXIF first so re-uploading the same JPEG with altered metadata still catches exact reuse
      const sanitized = validateAndSanitizePhoto(req.file);
      const match = await verifySameSpot(origBytes, sanitized.buffer);

      appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: match.identical_reused_image ? 'ghost_match_reused_flagged' : 'ghost_camera_checked',
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: {
          reference_photo_id: origPhoto.id,
          matcher: match.matcher,
          same_spot: Boolean(match.same_spot),
          identical_reused_image: Boolean(match.identical_reused_image),
          score: match.score
        }
      });
      saveStore(store);

      return res.json({
        ok: true,
        opencv_available: hasOpenCV(),
        reference_photo_id: origPhoto.id,
        metadata_stripped: sanitized.metadataStripped,
        match
      });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/ghost-match');
    }
  });

  // 3) Autonomous Drain Sensor (ESP32 + ultrasonic noise filtering + auto hazard case + silent fault)
  router.post('/iot/drain/reading', async (req, res) => {
    try {
      if (!verifyDeviceToken(req.headers['x-device-token'])) {
        return res.status(401).json({ error: 'Invalid or missing x-device-token.' });
      }
      const sensorId = String(req.body?.sensor_id || '').trim().slice(0, 64);
      if (!sensorId) return res.status(400).json({ error: 'sensor_id is required.' });

      const waterLevelCm = Number(req.body?.water_level_cm);
      const drainDepthCm = req.body?.drain_depth_cm !== undefined ? Number(req.body.drain_depth_cm) : undefined;
      const areaKey = String(req.body?.area_key || 'salt lake').trim().toLowerCase().slice(0, 80);
      const locationLabel = String(req.body?.location_label || `Drain Sensor ${sensorId}`).trim().slice(0, 240);
      const lat = req.body?.lat !== undefined && req.body?.lat !== '' ? Number(req.body.lat) : 22.5867;
      const lng = req.body?.lng !== undefined && req.body?.lng !== '' ? Number(req.body.lng) : 88.4178;
      const isSimulated = req.body?.is_simulated !== false && req.body?.is_simulated !== 'false';
      const nowIso = clock.nowIso();

      const out = await withCategoryLock('drain overflow|municipal', async () => {
        const store = loadStore();
        if (!Array.isArray(store.iot_sensors)) store.iot_sensors = [];
        let sensor = store.iot_sensors.find((s) => s.sensor_id === sensorId);
        if (!sensor) {
          sensor = {
            sensor_id: sensorId,
            area_key: areaKey,
            location_label: locationLabel,
            lat: Number.isFinite(lat) ? lat : null,
            lng: Number.isFinite(lng) ? lng : null,
            drain_depth_cm: Number.isFinite(drainDepthCm) ? drainDepthCm : 150,
            raw_window: [],
            high_streak: 0,
            pending_spikes: 0,
            status: 'online',
            active_case_id: null,
            is_simulated: isSimulated,
            last_seen_at: nowIso,
            silent_since: null
          };
          store.iot_sensors.push(sensor);
        }

        const readingResult = processSensorReading(sensor, waterLevelCm, drainDepthCm, nowIso);
        let openedCase = null;

        if (readingResult.triggered_alert) {
          const dept = departmentById.get('municipal') || routingRules.departments[0];
          const slaHours = Math.min(24, Number(dept.sla_hours) || 24);
          const now = clock.nowDate();
          const caseRow = {
            id: crypto.randomUUID(),
            ticket_code: generateTicketCode(),
            owner_id: 'system-iot-drain',
            source: 'iot_drain_sensor',
            sensor_id: sensorId,
            title: `Rising drain water detected by ${sensorId} (${readingResult.pct_full}% full)`,
            category: 'Drain Overflow',
            department: dept.id,
            department_name: `${dept.short_name} (Simulated)`,
            urgency: 'high',
            status: 'filed',
            is_hazard: true,
            is_simulated: isSimulated,
            lat: sensor.lat,
            lng: sensor.lng,
            location_label: sensor.location_label,
            area_key: sensor.area_key,
            sla_hours: slaHours,
            due_at: new Date(now.getTime() + slaHours * 3600 * 1000).toISOString(),
            auto_escalated_at: null,
            escalation_target: `${dept.escalation_target} (Simulated)`,
            english_letter: `Autonomous alert from ultrasonic drain sensor ${sensorId} at ${sensor.location_label}. Filtered water level reached ${readingResult.filtered_cm}cm (${readingResult.pct_full}% of ${sensor.drain_depth_cm}cm depth) for ${readingResult.high_streak} consecutive readings.`,
            regional_summary: '',
            rule_version: ruleVersion,
            rule_source: 'iot_drain.js',
            ai_suggestion: null,
            code_decision: {
              department: dept.id,
              category: 'Drain Overflow',
              sla_hours: slaHours,
              urgency: 'high',
              is_hazard: true,
              routing_source: 'iot_ultrasonic_threshold',
              reason: readingResult.reason
            },
            created_at: now.toISOString(),
            updated_at: now.toISOString()
          };
          store.cases.unshift(caseRow);
          sensor.active_case_id = caseRow.id;
          appendCaseEvent(store, {
            caseId: caseRow.id,
            actorId: 'system-iot-drain',
            eventType: 'iot_drain_auto_case',
            fromStatus: null,
            toStatus: 'filed',
            details: {
              sensor_id: sensorId,
              filtered_cm: readingResult.filtered_cm,
              pct_full: readingResult.pct_full,
              high_streak: readingResult.high_streak,
              is_simulated: isSimulated
            }
          });
          openedCase = sanitizeCaseForPublicHazard(caseRow);
        }

        saveStore(store);
        return {
          sensor: {
            sensor_id: sensor.sensor_id,
            area_key: sensor.area_key,
            location_label: sensor.location_label,
            status: sensor.status,
            drain_depth_cm: sensor.drain_depth_cm,
            last_filtered_cm: sensor.last_filtered_cm,
            last_pct_full: sensor.last_pct_full,
            high_streak: sensor.high_streak,
            active_case_id: sensor.active_case_id,
            last_seen_at: sensor.last_seen_at,
            is_simulated: Boolean(sensor.is_simulated)
          },
          reading: readingResult,
          opened_case: openedCase
        };
      });

      return res.status(out.opened_case ? 201 : 200).json({ ok: true, ...out });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/iot/drain/reading');
    }
  });

  router.get('/iot/drains', (_req, res) => {
    const store = loadStore();
    const sensors = (store.iot_sensors || []).map((s) => ({
      sensor_id: s.sensor_id,
      area_key: s.area_key,
      location_label: s.location_label,
      status: s.status,
      drain_depth_cm: s.drain_depth_cm,
      last_filtered_cm: s.last_filtered_cm,
      last_pct_full: s.last_pct_full,
      high_streak: s.high_streak,
      active_case_id: s.active_case_id,
      last_seen_at: s.last_seen_at,
      silent_since: s.silent_since || null,
      is_simulated: Boolean(s.is_simulated)
    }));
    return res.json({
      ok: true,
      count: sensors.length,
      silent_count: sensors.filter((s) => s.status === 'silent_fault').length,
      silent_timeout_minutes: Math.round(DEFAULT_SILENT_TIMEOUT_MS / 60000),
      sensors
    });
  });

  router.post('/iot/drains/check-heartbeat', writeLimiter, (req, res) => {
    if (!verifyDeviceToken(req.headers['x-device-token'])) {
      return res.status(401).json({ error: 'Invalid or missing x-device-token.' });
    }
    const store = loadStore();
    const silent = checkSilentSensors(store, clock.nowDate().getTime(), DEFAULT_SILENT_TIMEOUT_MS);
    saveStore(store);
    return res.json({
      ok: true,
      checked_at: clock.nowIso(),
      silent_count: silent.length,
      silent_sensors: silent
    });
  });

  // 4) Anonymous "Me too" (Semaphore-compatible ZK; 1 commitment/user epoch; public hazard cases only; NO IP logging!)
  router.post('/zk/register-commitment', writeLimiter, requireAuth, (req, res) => {
    const commitment = typeof req.body?.identity_commitment === 'string' ? req.body.identity_commitment.trim() : '';
    if (!commitment || commitment.length < 16 || commitment.length > 256) {
      return res.status(400).json({ error: 'Valid identity_commitment (16-256 chars) is required.' });
    }
    const store = loadStore();
    if (!Array.isArray(store.zk_commitments)) store.zk_commitments = [];
    if (!Array.isArray(store.zk_root_history)) store.zk_root_history = [];
    if (!Array.isArray(store.zk_epoch_members)) store.zk_epoch_members = [];

    // Sybil prevention: 1 commitment per authenticated user per epoch (keyed hash only, unlinked to commitment!)
    const memberToken = sha256Hex(`${ZK_EPOCH_SECRET}:epoch1:${req.user.id}`);
    if (store.zk_epoch_members.includes(memberToken)) {
      return res.status(409).json({ error: 'This verified resident account already registered an anonymous commitment.' });
    }

    const prevRoot = computeGroupMerkleRoot(store.zk_commitments);
    if (!store.zk_root_history.includes(prevRoot)) {
      store.zk_root_history.push(prevRoot);
      if (store.zk_root_history.length > 10) store.zk_root_history = store.zk_root_history.slice(-10);
    }

    store.zk_epoch_members.push(memberToken);
    if (!store.zk_commitments.includes(commitment)) {
      store.zk_commitments.push(commitment);
      // Sort lexically so insertion order NEVER correlates with registration timestamp/user!
      store.zk_commitments.sort();
    }
    saveStore(store);

    return res.status(201).json({
      ok: true,
      semaphore_zk_installed: hasSemaphore(),
      merkle_root: computeGroupMerkleRoot(store.zk_commitments),
      member_count: store.zk_commitments.length,
      privacy_note: 'Only your anonymous identity_commitment was added to the ward group; your account ID is NOT linked to it.'
    });
  });

  router.get('/zk/group', (_req, res) => {
    const store = loadStore();
    const commitments = Array.isArray(store.zk_commitments) ? store.zk_commitments : [];
    return res.json({
      ok: true,
      semaphore_zk_installed: hasSemaphore(),
      mode: hasSemaphore() ? 'semaphore_zk' : 'commitment_nullifier_fallback',
      merkle_root: computeGroupMerkleRoot(commitments),
      member_count: commitments.length
    });
  });

  router.get('/cases/:id/metoo', (req, res) => {
    const store = loadStore();
    const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
    if (!caseRow || !caseRow.is_hazard || caseRow.status === 'verified_fixed') {
      return res.status(404).json({ error: 'Public open hazard case not found.' });
    }
    const count = (store.metoo_nullifiers || []).filter((n) => n.case_id === caseRow.id).length;
    return res.json({
      ok: true,
      case_id: caseRow.id,
      anonymous_support_count: count,
      external_nullifier: computeExternalNullifier(caseRow.id),
      merkle_root: computeGroupMerkleRoot(store.zk_commitments || []),
      mode: hasSemaphore() ? 'semaphore_zk' : 'commitment_nullifier_fallback',
      privacy_guarantees: {
        auth_required: false,
        ip_logged: false,
        user_agent_logged: false,
        user_id_linked: false
      }
    });
  });

  // Intentionally NO requireAuth, NO IP lookup, NO User-Agent read, NO req.user read!
  router.post('/cases/:id/metoo', async (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow || !caseRow.is_hazard || caseRow.status === 'verified_fixed') {
        return res.status(404).json({ error: 'Public open hazard case not found.' });
      }

      const verified = await verifyAnonymousSupportProof({
        store,
        caseId: caseRow.id,
        payload: req.body || {}
      });

      if (!Array.isArray(store.metoo_nullifiers)) store.metoo_nullifiers = [];
      store.metoo_nullifiers.push({
        case_id: caseRow.id,
        nullifier_hash: verified.nullifier_hash,
        proof_mode: verified.proof_mode,
        created_at: clock.nowIso()
      });
      const count = store.metoo_nullifiers.filter((n) => n.case_id === caseRow.id).length;
      saveStore(store);

      return res.status(201).json({
        ok: true,
        case_id: caseRow.id,
        proof_mode: verified.proof_mode,
        anonymous_support_count: count,
        privacy_guarantees: {
          auth_required: false,
          ip_logged: false,
          user_agent_logged: false,
          user_id_linked: false
        }
      });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/metoo');
    }
  });

  // 5) Repair Crew Brain (Google OR-Tools VRP when installed; pure-JS danger-weighted 2-opt fallback)
  router.post('/crew/route', requireAuth, (req, res) => {
    const store = loadStore();
    const visibleOpen = store.cases.filter(
      (c) => c.status !== 'verified_fixed' && isUserCaseParty(store, req.user, c)
    );
    const depotIn = isPlainObject(req.body?.depot) ? req.body.depot : {};
    const latParsed = parseOptionalCoord(depotIn.lat);
    const lngParsed = parseOptionalCoord(depotIn.lng);
    const depot = {
      lat: latParsed.provided && Number.isFinite(latParsed.value) && latParsed.value >= -90 && latParsed.value <= 90 ? latParsed.value : 22.5726,
      lng: lngParsed.provided && Number.isFinite(lngParsed.value) && lngParsed.value >= -180 && lngParsed.value <= 180 ? lngParsed.value : 88.3639,
      label: asTrimmedString(depotIn.label, 'City Depot').slice(0, 80)
    };
    const route = optimizeCrewRoute(visibleOpen, depot);
    return res.json({
      ...route,
      ortools_available: hasOrTools(),
      planned_at: clock.nowIso()
    });
  });

  return router;
}

module.exports = { createTeammateBRouter, detectHazard };
