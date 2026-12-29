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
  validateAndSanitizePhoto,
  savePrivatePhoto,
  readPrivatePhoto
} = require('../lib/photo_security');
const { REPLY_TO_STATUS, getAllowedNextStatuses } = require('../lib/state_machine');
const { createRateLimiter } = require('../lib/rate_limit');
const {
  checkLoginLockout,
  recordLoginFailure,
  clearLoginFailures,
  checkDuplicateReportSpam,
  getSecuritySnapshot
} = require('../lib/security_shield');
const {
  verifySupabaseConnection,
  syncCaseToSupabase,
  syncReportToSupabase,
  syncReplyToSupabase,
  uploadEvidenceToSupabase
} = require('../lib/supabase_sync');
const { readOutbox, queueTestEmail } = require('../lib/email');
const { runEscalationSweep } = require('../lib/scheduler');

function detectHazard(text = '') {
  const s = String(text || '');
  const isElectrical = /\b(spark|sparking|fire|smoke|live wire|hanging wire|snapped wire|bare wire|shock|electrocution|short circuit|transformer|fallen pole)\b/i.test(s)
    || /(चिंगारी|नंगी तार|आग|स्पार्क|খোলা তার|আগুন|மின்சாரம்)/.test(s);
  const isGeneral = /\b(open manhole|manhole|sinkhole|cave-in|bridge crack|collapsed|gas leak|ambulance|accident)\b/i.test(s);
  if (!isElectrical && !isGeneral) return null;
  return {
    is_hazard: true,
    is_electrical: isElectrical,
    message: isElectrical
      ? 'Stay away. Call 112 (Emergency) or 1912 (Power Faults) immediately.'
      : 'Stay clear of the hazard. Call 112 (Emergency) immediately.',
    helplines: isElectrical ? ['112', '1912'] : ['112']
  };
}

function createTeammateBRouter({ routingRules, departmentById, classifyByKeywords }) {
  const router = express.Router();

  const authLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 30, name: 'auth' });
  const writeLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60, name: 'write' });

  const photoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PHOTO_BYTES + 1024 }
  });

  function parseOptionalPhoto(req, res, next) {
    photoUpload.single('photo')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `Photo exceeds ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB limit.` });
      }
      return res.status(400).json({ error: err.message || 'Invalid photo upload.' });
    });
  }

  function handleRouteError(res, err, label) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error(`[${label}]`, err);
    }
    return res.status(err.statusCode || 500).json({ error: err.message || 'Server error.' });
  }

  // -------------------------------------------------------------------------
  // Auth & Roles (email/password + Google OAuth redirect; role server-owned)
  // -------------------------------------------------------------------------
  router.get('/auth/config', (_req, res) => {
    res.json({
      supabase_configured: isSupabaseConfigured(),
      google_oauth_available: Boolean(
        (isSupabaseConfigured() && process.env.SUPABASE_URL) || process.env.GOOGLE_CLIENT_ID
      ),
      storage_mode: isSupabaseConfigured() ? 'supabase' : 'local_json_store',
      phone_otp_available: false
    });
  });

  router.post('/auth/register', authLimiter, (req, res) => {
    try {
      const { email, password, name } = req.body || {};
      const { user, token } = registerLocalUser({ email, password, name });
      setSessionCookie(res, token);
      return res.status(201).json({ ok: true, user, token });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/auth/register');
    }
  });

  router.post('/auth/login', authLimiter, (req, res) => {
    const { email, password } = req.body || {};
    const lock = checkLoginLockout(req, email);
    if (lock.locked) {
      res.set('Retry-After', String(lock.retrySec));
      return res.status(429).json({
        error: `Too many failed login attempts. Account temporarily locked for ${lock.retrySec}s.`
      });
    }
    try {
      const { user, token } = loginLocalUser({ email, password });
      clearLoginFailures(lock.key);
      setSessionCookie(res, token);
      return res.json({ ok: true, user, token });
    } catch (err) {
      recordLoginFailure(req, lock.key);
      return handleRouteError(res, err, 'POST /api/auth/login');
    }
  });

  router.post('/auth/logout', (req, res) => {
    logoutSession(req);
    clearSessionCookie(res);
    return res.json({ ok: true });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    return res.json({ ok: true, user: sanitizeProfile(req.user) });
  });

  router.get('/auth/google', (req, res) => {
    const redirectTo = String(req.query.redirect_to || `${req.protocol}://${req.get('host')}/`).slice(0, 300);
    if (isSupabaseConfigured()) {
      const base = process.env.SUPABASE_URL.replace(/\/$/, '');
      const url = `${base}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`;
      return res.redirect(302, url);
    }
    return res.status(501).json({
      error: 'Google login requires SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (with Google provider enabled in Supabase Auth).'
    });
  });

  // Admin-only role & ops endpoints
  router.get('/admin/users', requireRole('admin'), (_req, res) => {
    const store = loadStore();
    return res.json({ ok: true, users: store.profiles.map(sanitizeProfile) });
  });

  router.post('/admin/users/:id/role', requireRole('admin'), (req, res) => {
    try {
      const updated = updateUserRole(req.params.id, req.body?.role);
      return res.json({ ok: true, user: updated });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/admin/users/:id/role');
    }
  });

  router.post('/admin/run-escalation-sweep', requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, ...runEscalationSweep() });
  });

  router.get('/email/outbox', requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, test_mode: true, items: readOutbox().slice(-50).reverse() });
  });

  // Admin-only live security & anti-cheat dashboard snapshot (never exposes secrets)
  router.get('/admin/security-status', requireRole('admin'), (_req, res) => {
    return res.json(getSecuritySnapshot());
  });

  // -------------------------------------------------------------------------
  // Agreed API #1: POST /api/reports
  // Save a report and attach it to a new or nearby open case (250m)
  // -------------------------------------------------------------------------
  router.post('/reports', requireAuth, writeLimiter, parseOptionalPhoto, (req, res) => {
    try {
      const description = String(req.body?.description || req.body?.text || '').trim();
      const locationLabel = String(req.body?.location_label || req.body?.location || '').trim().slice(0, 240);
      const areaKey = String(req.body?.area_key || locationLabel.split(',')[0] || '').trim().toLowerCase().slice(0, 80);
      const languageCode = String(req.body?.language_code || 'en-IN').trim().slice(0, 16);
      const attachToCaseId = req.body?.case_id ? String(req.body.case_id).trim() : null;
      const lat = req.body?.lat !== undefined && req.body?.lat !== '' ? Number(req.body.lat) : null;
      const lng = req.body?.lng !== undefined && req.body?.lng !== '' ? Number(req.body.lng) : null;
      const dueAtOverride = req.body?.due_at ? new Date(req.body.due_at) : null;

      if (!description || description.length < 5) {
        return res.status(400).json({ error: 'description must be at least 5 characters.' });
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
      if ((lat !== null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
          (lng !== null && (!Number.isFinite(lng) || lng < -180 || lng > 180))) {
        return res.status(400).json({ error: 'Invalid latitude or longitude.' });
      }
      if (dueAtOverride && Number.isNaN(dueAtOverride.getTime())) {
        return res.status(400).json({ error: 'Invalid due_at timestamp.' });
      }

      const store = loadStore();

      // Classify department using deterministic routing rules (never let LLM mutate DB status)
      const requestedDept = String(req.body?.department || '').trim();
      const classified = departmentById.has(requestedDept)
        ? { department: departmentById.get(requestedDept) }
        : classifyByKeywords(description);
      const dept = classified.department || routingRules.departments[0];
      const hazard = detectHazard(description);
      const isHazard = Boolean(hazard) || req.body?.is_hazard === true || req.body?.is_hazard === 'true';

      // Optional photo validation, metadata stripping, private storage save, and reuse hash check
      let photoRecord = null;
      let photoHash = null;
      let isReusedPhoto = false;
      if (req.file) {
        const sanitized = validateAndSanitizePhoto(req.file);
        isReusedPhoto = isPhotoHashReused(store, sanitized.sha256Hash);
        const saved = savePrivatePhoto(sanitized);
        photoHash = sanitized.sha256Hash;
        photoRecord = {
          id: crypto.randomUUID(),
          case_id: null, // filled below
          uploaded_by: req.user.id,
          storage_path: saved.storagePath,
          mime_type: sanitized.mimeType,
          size_bytes: sanitized.sizeBytes,
          sha256_hash: sanitized.sha256Hash,
          kind: 'initial',
          is_reused: isReusedPhoto,
          metadata_stripped: sanitized.metadataStripped,
          created_at: new Date().toISOString()
        };
        photoRecord._buffer = sanitized.buffer;
      }

      let caseRow = null;
      let attachedToExisting = false;

      if (attachToCaseId) {
        const existing = store.cases.find((c) => c.id === attachToCaseId);
        if (!existing) return res.status(404).json({ error: 'Target case_id not found.' });
        if (!isUserCaseParty(store, req.user, existing)) {
          return res.status(403).json({ error: 'Cannot attach a report to another user’s private case.' });
        }
        caseRow = existing;
        attachedToExisting = true;
      } else if (lat !== null && lng !== null) {
        const nearby = findNearbyOpenCase(store, { lat, lng, department: dept.id, radiusMeters: 250 });
        // Only auto-attach if caller owns it or is staff (respects private isolation!)
        if (nearby && isUserCaseParty(store, req.user, nearby.caseRow)) {
          caseRow = nearby.caseRow;
          attachedToExisting = true;
        }
      }

      const now = new Date();
      if (!caseRow) {
        const slaHours = Number(dept.sla_hours) || 72;
        const dueAt = dueAtOverride || new Date(now.getTime() + slaHours * 3600 * 1000);
        const category = String(req.body?.category || dept.short_name).trim().slice(0, 120);
        const urgencyRaw = String(req.body?.urgency || (isHazard ? 'high' : slaHours <= 24 ? 'high' : 'medium')).toLowerCase();
        const urgency = ['low', 'medium', 'high'].includes(urgencyRaw) ? urgencyRaw : 'medium';

        caseRow = {
          id: crypto.randomUUID(),
          ticket_code: generateTicketCode(),
          owner_id: req.user.id,
          title: String(req.body?.title || description.slice(0, 80)).trim().slice(0, 140),
          category,
          department: dept.id,
          department_name: `${dept.short_name} (Simulated)`,
          urgency,
          status: 'drafted', // NEVER show "Submitted" unless actually sent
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
      }

      const report = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        user_id: req.user.id,
        description,
        language_code: languageCode,
        photo_id: photoRecord?.id || null,
        photo_path: photoRecord?.storage_path || null,
        photo_hash: photoHash,
        is_reused_photo: isReusedPhoto,
        created_at: now.toISOString()
      };
      store.reports.push(report);

      if (photoRecord) {
        photoRecord.case_id = caseRow.id;
        const { _buffer, ...persistedPhoto } = photoRecord;
        store.evidence_photos.push(persistedPhoto);
        if (isSupabaseConfigured() && _buffer) {
          photoRecord._syncPromise = () => uploadEvidenceToSupabase(persistedPhoto, _buffer);
        }
      }

      appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: attachedToExisting ? 'report_attached' : 'report_created',
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: {
          report_id: report.id,
          has_photo: Boolean(photoRecord),
          is_reused_photo: isReusedPhoto
        }
      });

      saveStore(store);

      // Mirror to Supabase Postgres + Private Storage when configured (non-blocking)
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => syncReportToSupabase(report))
          .then(() => (photoRecord?._syncPromise ? photoRecord._syncPromise() : null))
          .catch(() => {});
      }

      return res.status(201).json({
        ok: true,
        attached_to_existing: attachedToExisting,
        safety_alert: hazard,
        case: sanitizeCaseForResponse(store, caseRow),
        report: { ...report, photo_url: photoRecord ? `/api/evidence/${photoRecord.id}` : null },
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
      return handleRouteError(res, err, 'POST /api/reports');
    }
  });

  // List caller-visible cases (replaces localStorage!)
  router.get('/cases', requireAuth, (req, res) => {
    const store = loadStore();
    const statusFilter = req.query.status ? String(req.query.status).trim().toLowerCase() : null;
    const deptFilter = req.query.department ? String(req.query.department).trim().toLowerCase() : null;
    const visible = store.cases
      .filter((c) => isUserCaseParty(store, req.user, c))
      .filter((c) => !statusFilter || statusFilter === 'all' || c.status === statusFilter)
      .filter((c) => !deptFilter || deptFilter === 'all' || c.department === deptFilter)
      .map((c) => ({
        ...sanitizeCaseForResponse(store, c),
        allowed_next_statuses: getAllowedNextStatuses(c.status)
      }));
    return res.json({ ok: true, count: visible.length, cases: visible });
  });

  // -------------------------------------------------------------------------
  // Agreed API #2: GET /api/cases/:id
  // Case details and full event history (strict owner / officer / admin gate)
  // -------------------------------------------------------------------------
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
  router.post('/cases/:id/transition', requireAuth, writeLimiter, (req, res) => {
    try {
      const toStatus = String(req.body?.to_status || '').trim().toLowerCase();
      const note = String(req.body?.note || '').trim().slice(0, 500);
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

  // -------------------------------------------------------------------------
  // Agreed API #3: POST /api/cases/:id/replies
  // Add a department reply (officer/admin only, labelled simulated when demo)
  // -------------------------------------------------------------------------
  router.post('/cases/:id/replies', requireRole('officer', 'admin'), writeLimiter, (req, res) => {
    try {
      const replyLabel = String(req.body?.reply_label || 'acknowledged').trim().toLowerCase();
      const message = String(req.body?.message || '').trim();
      const isSimulated = req.body?.is_simulated !== false && req.body?.is_simulated !== 'false';

      if (!Object.prototype.hasOwnProperty.call(REPLY_TO_STATUS, replyLabel)) {
        return res.status(400).json({
          error: 'reply_label must be one of: acknowledged, transferred, needs_info, claimed_fixed.'
        });
      }
      if (!message || message.length < 3) {
        return res.status(400).json({ error: 'Reply message is required.' });
      }

      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });

      const reply = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        actor_id: req.user.id,
        actor_role: req.user.role,
        reply_label: replyLabel,
        message: message.slice(0, 2000),
        is_simulated: isSimulated,
        approved_by: req.user.id,
        created_at: new Date().toISOString()
      };
      store.department_replies.push(reply);

      const targetStatus = REPLY_TO_STATUS[replyLabel];
      if (caseRow.status !== targetStatus) {
        // Deterministic code transitions status (never the LLM)
        transitionCaseStatus(store, {
          caseRow,
          toStatus: targetStatus,
          actor: req.user,
          eventType: 'department_reply',
          details: { reply_id: reply.id, reply_label: replyLabel, is_simulated: isSimulated }
        });
      } else {
        appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: 'department_reply',
          fromStatus: caseRow.status,
          toStatus: caseRow.status,
          details: { reply_id: reply.id, reply_label: replyLabel, is_simulated: isSimulated }
        });
      }

      saveStore(store);
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => syncReplyToSupabase(reply))
          .catch(() => {});
      }
      return res.status(201).json({ ok: true, reply, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/replies');
    }
  });

  // -------------------------------------------------------------------------
  // Agreed API #4: POST /api/cases/:id/evidence
  // Upload follow-up photo (private storage, magic-byte check, metadata stripped)
  // -------------------------------------------------------------------------
  router.post('/cases/:id/evidence', requireAuth, writeLimiter, parseOptionalPhoto, (req, res) => {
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

      const kindRaw = String(req.body?.kind || 'follow_up').trim().toLowerCase();
      const kind = ['initial', 'follow_up', 'closure_claim'].includes(kindRaw) ? kindRaw : 'follow_up';
      const stillUnresolved = req.body?.still_unresolved === true || req.body?.still_unresolved === 'true';

      const sanitized = validateAndSanitizePhoto(req.file);
      const isReused = isPhotoHashReused(store, sanitized.sha256Hash);
      const saved = savePrivatePhoto(sanitized);

      const photoRecord = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        uploaded_by: req.user.id,
        storage_path: saved.storagePath,
        mime_type: sanitized.mimeType,
        size_bytes: sanitized.sizeBytes,
        sha256_hash: sanitized.sha256Hash,
        kind,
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
          kind,
          sha256_hash: sanitized.sha256Hash,
          is_reused: isReused,
          metadata_stripped: sanitized.metadataStripped
        }
      });

      // Team contract "Done when": simulated resolved reply + follow-up photo showing problem remains -> reopens case
      if (stillUnresolved && caseRow.status === 'claimed_fixed') {
        transitionCaseStatus(store, {
          caseRow,
          toStatus: 'reopened',
          actor: req.user,
          eventType: 'reopened_with_evidence',
          details: { evidence_id: photoRecord.id, note: String(req.body?.note || 'Problem remains').slice(0, 300) }
        });
      }

      saveStore(store);
      if (isSupabaseConfigured()) {
        syncCaseToSupabase(caseRow)
          .then(() => uploadEvidenceToSupabase(photoRecord, sanitized.buffer))
          .catch(() => {});
      }
      return res.status(201).json({
        ok: true,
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
      return handleRouteError(res, err, 'POST /api/cases/:id/evidence');
    }
  });

  // Private authenticated photo download (never served via express.static!)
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

  // Manual escalation (owner/staff; queues test-mode email only)
  router.post('/cases/:id/escalate', requireAuth, writeLimiter, (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden: you do not have access to this case.' });
      }
      const { event } = transitionCaseStatus(store, {
        caseRow,
        toStatus: 'escalated',
        actor: req.user,
        bypassRole: req.user.id === caseRow.owner_id,
        eventType: 'manual_escalation',
        details: { reason: String(req.body?.reason || 'Citizen escalated case').slice(0, 300) }
      });
      const emailRecord = queueTestEmail({
        caseId: caseRow.id,
        recipient: process.env.TEST_ESCALATION_EMAIL || 'escalations@example.com',
        subject: `[TEST] Escalation: ${caseRow.ticket_code} (${caseRow.department})`,
        body: `Case ${caseRow.ticket_code} escalated manually by ${req.user.email}.`
      });
      saveStore(store);
      return res.json({ ok: true, event, email_notice: emailRecord, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/escalate');
    }
  });

  // -------------------------------------------------------------------------
  // Agreed API #5: GET /api/hazards
  // Public-safe open dangerous reports in an area (NO private PII, coarse coords)
  // -------------------------------------------------------------------------
  router.get('/supabase/status', async (_req, res) => {
    if (!isSupabaseConfigured()) {
      return res.json({ configured: false, connected: false, mode: 'local_json_store' });
    }
    const status = await verifySupabaseConnection();
    return res.json({
      configured: true,
      connected: status.connected,
      schema_ready: status.schema_ready,
      bucket_exists: status.bucket_exists,
      bucket_is_private: status.bucket_is_private,
      mode: status.mode
    });
  });

  router.get('/hazards', (req, res) => {
    const store = loadStore();
    const area = String(req.query.area || '').trim().toLowerCase();
    const lat = req.query.lat !== undefined && req.query.lat !== '' ? Number(req.query.lat) : null;
    const lng = req.query.lng !== undefined && req.query.lng !== '' ? Number(req.query.lng) : null;
    const radiusKm = Math.max(0.5, Math.min(50, Number(req.query.radius_km) || 5));

    const hazards = store.cases
      .filter((c) => c.is_hazard && c.status !== 'verified_fixed')
      .filter((c) => {
        if (area) {
          return String(c.area_key || '').includes(area) || String(c.location_label || '').toLowerCase().includes(area);
        }
        return true;
      })
      .filter((c) => {
        if (lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng)) {
          if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) return false;
          return haversineMeters({ lat, lng }, { lat: c.lat, lng: c.lng }) <= radiusKm * 1000;
        }
        return true;
      })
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
