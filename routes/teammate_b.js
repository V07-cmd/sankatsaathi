'use strict';

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const {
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
  deriveCoarseAreaKey,
  sanitizeProfile,
  generateTicketCode
} = require('../lib/db');
const {
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireRole,
  registerLocalUser,
  loginLocalUser,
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
const { readOutbox, queueTestEmail } = require('../lib/email');
const { runEscalationSweep } = require('../lib/scheduler');
const { detectHazard } = require('../lib/hazard');

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function asTrimmedString(v, fallback = '') {
  return typeof v === 'string' ? v.trim() : fallback;
}

function parseOptionalCoord(raw) {
  if (raw === undefined || raw === null) return { provided: false, value: null };
  if (typeof raw === 'string' && raw.trim() === '') return { provided: false, value: null };
  if (typeof raw === 'boolean' || Array.isArray(raw) || (typeof raw === 'object')) {
    return { provided: true, value: NaN };
  }
  const n = Number(raw);
  return { provided: true, value: n };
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

function createTeammateBRouter({ routingRules, departmentById, classifyByKeywords }) {
  const router = express.Router();

  const authLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 30, name: 'auth' });
  const writeLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60, name: 'write' });

  const photoUpload = multer({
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

  function parseOptionalPhoto(req, res, next) {
    photoUpload.single('photo')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `Photo exceeds ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB limit.` });
      }
      return res.status(err.statusCode || 400).json({ error: err.message || 'Invalid photo upload.' });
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
  // Auth & Roles (email/password + Google OAuth redirect; role server-owned)
  // -------------------------------------------------------------------------
  router.get('/auth/config', (_req, res) => {
    res.json({
      supabase_configured: isSupabaseConfigured(),
      // Direct Google OAuth is only active when Supabase Auth is configured
      google_oauth_available: isSupabaseConfigured(),
      storage_mode: 'local_json_store',
      auth_mode: isSupabaseConfigured() ? 'local_and_supabase_auth' : 'local_auth',
      phone_otp_available: false
    });
  });

  router.post('/auth/register', authLimiter, (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const { email, password, name } = req.body;
      const { user, token } = registerLocalUser({ email, password, name });
      setSessionCookie(res, token, req);
      return res.status(201).json({ ok: true, user, token });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/auth/register');
    }
  });

  router.post('/auth/login', authLimiter, (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      const { email, password } = req.body;
      const { user, token } = loginLocalUser({ email, password });
      setSessionCookie(res, token, req);
      return res.json({ ok: true, user, token });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/auth/login');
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
    if (!isSupabaseConfigured()) {
      return res.status(501).json({
        error: 'Google login requires SUPABASE_URL + SUPABASE_ANON_KEY + SUPABASE_SERVICE_ROLE_KEY (with Google provider enabled in Supabase Auth).'
      });
    }
    const configuredBase = (process.env.APP_BASE_URL || '').replace(/\/$/, '');
    const fallbackOrigin = configuredBase || `${req.protocol}://${req.get('host')}`;
    const redirectTo = validateOAuthRedirect(req.query.redirect_to, fallbackOrigin);
    const base = process.env.SUPABASE_URL.replace(/\/$/, '');
    const url = `${base}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`;
    return res.redirect(302, url);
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

  router.post('/admin/run-escalation-sweep', writeLimiter, requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, ...runEscalationSweep() });
  });

  router.get('/email/outbox', requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, test_mode: true, items: readOutbox().slice(-100).reverse() });
  });

  // -------------------------------------------------------------------------
  // Agreed API #1: POST /api/reports
  // Save a report and attach it to a new or caller-owned nearby open case (250m)
  // -------------------------------------------------------------------------
  router.post('/reports', writeLimiter, requireAuth, parseOptionalPhoto, (req, res) => {
    let savedPhotoPath = null;
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const description = asTrimmedString(body.description || body.text);
      const locationLabel = asTrimmedString(body.location_label || body.location).slice(0, 240);
      const rawArea = asTrimmedString(body.area_key || locationLabel.split(',')[0]);
      const areaKey = deriveCoarseAreaKey(rawArea);
      const languageCode = asTrimmedString(body.language_code, 'en-IN').slice(0, 16);
      const attachToCaseId = asTrimmedString(body.case_id) || null;
      const latParsed = parseOptionalCoord(body.lat);
      const lngParsed = parseOptionalCoord(body.lng);

      if (!description || description.length < 5) {
        return res.status(400).json({ error: 'description must be at least 5 characters.' });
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

      const store = loadStore();

      // Classify department deterministically (never let LLM mutate DB status)
      const requestedDept = asTrimmedString(body.department);
      const classified = departmentById.has(requestedDept)
        ? { department: departmentById.get(requestedDept) }
        : classifyByKeywords(description);
      const dept = classified.department || routingRules.departments[0];
      const hazard = detectHazard(description);
      // Citizens cannot spoof public hazards on non-hazard reports; server derives is_hazard
      const isHazard = Boolean(hazard);

      let caseRow = null;
      let attachedToExisting = false;

      if (attachToCaseId) {
        const existing = store.cases.find((c) => c.id === attachToCaseId);
        if (!existing) return res.status(404).json({ error: 'Target case_id not found.' });
        if (!isUserCaseParty(store, req.user, existing)) {
          return res.status(403).json({ error: 'Cannot attach a report to another user’s private case.' });
        }
        if (existing.status === 'verified_fixed') {
          return res.status(409).json({ error: 'Cannot attach a new report to a closed verified_fixed case.' });
        }
        caseRow = existing;
        attachedToExisting = true;
      } else if (lat !== null && lng !== null) {
        // Filter to caller-owned/reported cases FIRST so another user's closer private case doesn't mask caller's own!
        const nearby = findNearbyOpenCase(store, {
          lat,
          lng,
          department: dept.id,
          radiusMeters: 250,
          filterFn: (c) => c.owner_id === req.user.id || store.reports.some((r) => r.case_id === c.id && r.user_id === req.user.id)
        });
        if (nearby) {
          caseRow = nearby.caseRow;
          attachedToExisting = true;
        }
      }

      // Validate & write optional photo AFTER case auth/404 checks to avoid orphaned files
      let sanitizedPhoto = null;
      if (req.file) sanitizedPhoto = validateAndSanitizePhoto(req.file);

      const now = new Date();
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
          created_at: now.toISOString()
        };
      }

      if (!caseRow) {
        const slaHours = Number(dept.sla_hours) || 72;
        const dueAt = dueAtOverride || new Date(now.getTime() + slaHours * 3600 * 1000);
        const category = asTrimmedString(body.category, dept.short_name).slice(0, 120);
        const urgencyRaw = asTrimmedString(body.urgency).toLowerCase();
        const urgency = ['low', 'medium', 'high'].includes(urgencyRaw)
          ? urgencyRaw
          : (isHazard ? 'high' : slaHours <= 24 ? 'high' : 'medium');

        caseRow = {
          id: crypto.randomUUID(),
          ticket_code: generateTicketCode(store.cases),
          owner_id: req.user.id,
          title: asTrimmedString(body.title, description.slice(0, 80)).slice(0, 140),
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
          english_letter: asTrimmedString(body.english_letter).slice(0, 10000),
          regional_summary: asTrimmedString(body.regional_summary).slice(0, 4000),
          created_at: now.toISOString(),
          updated_at: now.toISOString()
        };
        store.cases.unshift(caseRow);
        appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: 'case_created',
          fromStatus: null,
          toStatus: 'drafted',
          details: { department: dept.id, is_hazard: isHazard, is_simulated: true }
        });
      } else {
        // Upgrade hazard/urgency/timestamp if a new report attached to an existing open case is hazardous
        if (isHazard && !caseRow.is_hazard) {
          caseRow.is_hazard = true;
          caseRow.urgency = 'high';
        }
        caseRow.updated_at = now.toISOString();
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

      appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: isReusedPhoto ? 'reused_photo_flagged' : (attachedToExisting ? 'report_attached' : 'report_created'),
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: {
          report_id: report.id,
          has_photo: Boolean(photoRecord),
          is_reused_photo: isReusedPhoto
        }
      });

      saveStore(store);

      // Never leak internal photo_path UUID filename
      const { photo_path: _omitPath, ...safeReport } = report;
      return res.status(201).json({
        ok: true,
        attached_to_existing: attachedToExisting,
        safety_alert: hazard,
        case: sanitizeCaseForResponse(store, caseRow),
        report: { ...safeReport, photo_url: photoRecord ? `/api/evidence/${photoRecord.id}` : null },
        photo: photoRecord
          ? {
              id: photoRecord.id,
              sha256_hash: photoRecord.sha256_hash,
              is_reused: photoRecord.is_reused,
              metadata_stripped: photoRecord.metadata_stripped,
              size_bytes: photoRecord.size_bytes,
              url: `/api/evidence/${photoRecord.id}`
            }
          : null
      });
    } catch (err) {
      if (savedPhotoPath) deletePrivatePhoto(savedPhotoPath);
      return handleRouteError(res, err, 'POST /api/reports');
    }
  });

  // List caller-visible cases with bounded pagination
  router.get('/cases', requireAuth, (req, res) => {
    const store = loadStore();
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
  router.get('/cases/:id', requireAuth, (req, res) => {
    const store = loadStore();
    const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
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
        caseRow,
        toStatus,
        actor: req.user,
        eventType: 'status_changed',
        details: { note, actor_role: req.user.role }
      });
      saveStore(store);
      return res.json({ ok: true, event, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/transition');
    }
  });

  // Agreed API #3: POST /api/cases/:id/replies
  router.post('/cases/:id/replies', writeLimiter, requireRole('officer', 'admin'), (req, res) => {
    try {
      if (!isPlainObject(req.body)) return res.status(400).json({ error: 'Invalid JSON body.' });
      if (typeof req.body.reply_label !== 'string' || !req.body.reply_label.trim()) {
        return res.status(400).json({
          error: 'reply_label must be one of: acknowledged, transferred, needs_info, claimed_fixed.'
        });
      }
      const replyLabel = req.body.reply_label.trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(REPLY_TO_STATUS, replyLabel)) {
        return res.status(400).json({
          error: 'reply_label must be one of: acknowledged, transferred, needs_info, claimed_fixed.'
        });
      }
      if (typeof req.body.message !== 'string' || req.body.message.trim().length < 3 || req.body.message.length > 2000) {
        return res.status(400).json({ error: 'Reply message must be a string between 3 and 2000 characters.' });
      }
      const message = req.body.message.trim();
      const isSimulated = req.body.is_simulated !== false && req.body.is_simulated !== 'false';

      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });

      const replyId = crypto.randomUUID();
      const targetStatus = REPLY_TO_STATUS[replyLabel];
      // Don't let an 'acknowledged' reply silently downgrade escalated/reopened cases
      const shouldTransition = caseRow.status !== targetStatus &&
        !(targetStatus === 'acknowledged' && (caseRow.status === 'escalated' || caseRow.status === 'reopened'));

      if (shouldTransition) {
        transitionCaseStatus(store, {
          caseRow,
          toStatus: targetStatus,
          actor: req.user,
          eventType: 'department_reply',
          details: { reply_id: replyId, reply_label: replyLabel, is_simulated: isSimulated }
        });
      } else {
        appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: 'department_reply',
          fromStatus: caseRow.status,
          toStatus: caseRow.status,
          details: { reply_id: replyId, reply_label: replyLabel, is_simulated: isSimulated }
        });
      }

      const reply = {
        id: replyId,
        case_id: caseRow.id,
        actor_id: req.user.id,
        actor_role: req.user.role,
        reply_label: replyLabel,
        message,
        is_simulated: isSimulated,
        approved_by: req.user.id,
        created_at: new Date().toISOString()
      };
      store.department_replies.push(reply);
      saveStore(store);

      const { actor_id: _a, approved_by: _b, actor_role: _r, ...safeReply } = reply;
      return res.status(201).json({ ok: true, reply: safeReply, case: sanitizeCaseForResponse(store, caseRow) });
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
  router.post('/cases/:id/evidence', writeLimiter, requireAuth, authorizeCaseForUpload, parseOptionalPhoto, (req, res) => {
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
        created_at: new Date().toISOString()
      };
      store.evidence_photos.push(photoRecord);

      appendCaseEvent(store, {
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
      if (stillUnresolved && caseRow.status === 'claimed_fixed') {
        transitionCaseStatus(store, {
          caseRow,
          toStatus: 'reopened',
          actor: req.user,
          eventType: 'reopened_with_evidence',
          details: { evidence_id: photoRecord.id, note: asTrimmedString(body.note, 'Problem remains').slice(0, 300) }
        });
        reopened = true;
      }

      saveStore(store);
      return res.status(201).json({
        ok: true,
        reopened,
        evidence: {
          id: photoRecord.id,
          case_id: photoRecord.case_id,
          mime_type: photoRecord.mime_type,
          size_bytes: photoRecord.size_bytes,
          sha256_hash: photoRecord.sha256_hash,
          kind: photoRecord.kind,
          is_reused: photoRecord.is_reused,
          metadata_stripped: photoRecord.metadata_stripped,
          url: `/api/evidence/${photoRecord.id}`,
          created_at: photoRecord.created_at
        },
        case: sanitizeCaseForResponse(store, caseRow)
      });
    } catch (err) {
      if (savedPhotoPath) deletePrivatePhoto(savedPhotoPath);
      return handleRouteError(res, err, 'POST /api/cases/:id/evidence');
    }
  });

  // Private authenticated photo download
  router.get('/evidence/:id', requireAuth, (req, res) => {
    const store = loadStore();
    const photo = store.evidence_photos.find((e) => e.id === req.params.id);
    if (!photo) return res.status(404).json({ error: 'Evidence photo not found.' });
    const caseRow = store.cases.find((c) => c.id === photo.case_id);
    if (!caseRow || !isUserCaseParty(store, req.user, caseRow)) {
      return res.status(403).json({ error: 'Forbidden: private evidence photo.' });
    }
    const bytes = readPrivatePhoto(photo.storage_path);
    if (!bytes) return res.status(404).json({ error: 'Stored image file missing.' });
    res.set('Content-Type', photo.mime_type);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(bytes);
  });

  // Manual escalation (owner/staff; saves state BEFORE queuing test email)
  router.post('/cases/:id/escalate', writeLimiter, requireAuth, (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden: you do not have access to this case.' });
      }
      const reason = isPlainObject(req.body) ? asTrimmedString(req.body.reason, 'Citizen escalated case').slice(0, 300) : 'Citizen escalated case';
      const { event } = transitionCaseStatus(store, {
        caseRow,
        toStatus: 'escalated',
        actor: req.user,
        bypassRole: req.user.id === caseRow.owner_id,
        eventType: 'manual_escalation',
        details: { reason }
      });
      saveStore(store);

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
      .filter((c) => {
        if (!area) return true;
        return deriveCoarseAreaKey(c.area_key).includes(area);
      })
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

  return router;
}

module.exports = { createTeammateBRouter, detectHazard };
