'use strict';

const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const clock = require('../lib/clock');
const {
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
const { readOutbox, queueTestEmail } = require('../lib/email');
const { runEscalationSweep } = require('../lib/scheduler');
const { analyzeDepartmentReply } = require('../lib/reply_reader');
const { savePendingVoiceNote } = require('../lib/outage_queue');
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
  computeGroupMerkleRoot,
  computeExternalNullifier,
  verifyAnonymousSupportProof
} = require('../lib/zk_metoo');
const { hasOrTools, optimizeCrewRoute } = require('../lib/crew_router');

// Multilingual danger detector (zero-AI, works even during complete AI outage!)
function detectHazard(text = '') {
  const s = String(text || '');
  const isElectrical = /\b(spark|sparking|fire|smoke|live wire|hanging wire|snapped wire|bare wire|shock|electrocution|short circuit|transformer|fallen pole|power line|current leak)\b/i.test(s)
    || /(चिंगारी|नंगी तार|बिजली का तार|आग|स्पार्क|करंट|খোলা তার|আগুন|স্পার্ক|শক|மின்சாரம்|தீ|கம்பி|విద్యుత్|మంట|ವಿದ್ಯುತ್|ಬೆಂಕಿ|വൈദ്യുതി|തീ|वीज|आग|વીજળી|આગ|ਬਿਜਲੀ|ਅੱਗ|ବିଦ୍ୟୁତ୍|ନିଆଁ|nangi taar|chingari|aag|bijli ka taar)/i.test(s);
  const isGeneral = /\b(open manhole|manhole|missing manhole|sinkhole|cave-in|bridge crack|collapsed|collapse|gas leak|ambulance|accident|deep pit|drowning)\b/i.test(s)
    || /(खुला मैनहोल|मैनहोल|गहरा गड्ढा|हादसा|ब्रिज टूट|খোলা ম্যানহোল|গভীর গর্ত|দুর্ঘটনা|வெளிப்படையான மேன்ஹோல்|குழி|మ్యాన్‌హోల్|ಗುಂಡಿ|മാൻഹോൾ|खड्डा|ખાડો|ਟੋਆ|ଗାତ|khula manhole|gaddha|hadsa)/i.test(s);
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

function createTeammateBRouter({ routingRules, departmentById, classifyByKeywords, callReplyModel = null }) {
  const router = express.Router();
  const ruleVersion = routingRules.version || '2.0.0';
  const ruleSource = 'routing_rules.json';

  const authLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 30, name: 'auth' });
  const writeLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 600, name: 'write' });

  const mediaUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PHOTO_BYTES + 1024 }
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
      return res.status(400).json({ error: err.message || 'Invalid file upload.' });
    });
  }

  function handleRouteError(res, err, label) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error(`[${label}]`, err);
    }
    return res.status(err.statusCode || 500).json({ error: err.message || 'Server error.' });
  }

  // -------------------------------------------------------------------------
  // Auth & Roles
  // -------------------------------------------------------------------------
  router.get('/auth/config', (_req, res) => {
    res.json({
      supabase_configured: isSupabaseConfigured(),
      google_oauth_available: Boolean(
        (isSupabaseConfigured() && process.env.SUPABASE_URL) || process.env.GOOGLE_CLIENT_ID
      ),
      storage_mode: isSupabaseConfigured() ? 'supabase' : 'local_json_store',
      phone_otp_available: false,
      rule_version: ruleVersion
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
    try {
      const { email, password } = req.body || {};
      const { user, token } = loginLocalUser({ email, password });
      setSessionCookie(res, token);
      return res.json({ ok: true, user, token });
    } catch (err) {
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
      return res.redirect(302, `${base}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`);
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
      return res.json({ ok: true, user: updateUserRole(req.params.id, req.body?.role) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/admin/users/:id/role');
    }
  });

  router.post('/admin/run-escalation-sweep', requireRole('admin'), (req, res) => {
    const forceRecover = Boolean(req.body?.force_recover);
    return res.json({ ok: true, ...runEscalationSweep(clock.nowDate(), { forceRecover }) });
  });

  router.get('/admin/pending-voice', requireRole('admin', 'officer'), (_req, res) => {
    const store = loadStore();
    return res.json({ ok: true, count: (store.pending_voice_notes || []).length, items: store.pending_voice_notes || [] });
  });

  router.get('/email/outbox', requireRole('admin'), (_req, res) => {
    return res.json({ ok: true, test_mode: true, items: readOutbox().slice(-100).reverse() });
  });

  // -------------------------------------------------------------------------
  // Public Tamper-Evident Audit Endpoints (hash chain + daily fingerprint)
  // -------------------------------------------------------------------------
  router.get('/audit/verify', (_req, res) => {
    const store = loadStore();
    const result = verifyEventChain(store);
    return res.status(result.ok ? 200 : 409).json(result);
  });

  router.get('/audit/fingerprint', (_req, res) => {
    const store = loadStore();
    const latest = publishDailyFingerprint(store);
    return res.json({
      ok: latest.chain_ok,
      today: latest,
      published_history: readDailyFingerprints().slice(-30)
    });
  });

  // -------------------------------------------------------------------------
  // Time Machine Clock & 7-day Simulated Department Playback
  // -------------------------------------------------------------------------
  router.get('/timemachine/clock', (_req, res) => {
    return res.json({ ok: true, clock: clock.getState() });
  });

  router.post('/timemachine/advance', requireAuth, (req, res) => {
    const hours = Number(req.body?.hours || 0);
    const ms = Number.isFinite(hours) ? hours * 3600 * 1000 : Number(req.body?.ms || 0);
    const state = clock.advanceMs(ms);
    const sweep = runEscalationSweep(clock.nowDate());
    return res.json({ ok: true, clock: state, sweep });
  });

  router.post('/timemachine/reset', requireAuth, (_req, res) => {
    return res.json({ ok: true, clock: clock.reset() });
  });

  // Simulates a full 7-day lifecycle (delays | transfers | lies_fixed) for one case
  router.post('/timemachine/step', requireAuth, (req, res) => {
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

  // -------------------------------------------------------------------------
  // Agreed API #1: POST /api/reports
  // Race-proof merging (per-category lock + 250m nearby search) + AI-outage safe!
  // -------------------------------------------------------------------------
  router.post('/reports', requireAuth, writeLimiter, parseOptionalMedia, async (req, res) => {
    try {
      const descriptionRaw = String(req.body?.description || req.body?.text || '').trim();
      const hasAudio = Boolean(req.audioFile);
      const description = descriptionRaw || (hasAudio ? 'Voice note saved for transcription (AI outage fallback)' : '');
      const locationLabel = String(req.body?.location_label || req.body?.location || '').trim().slice(0, 240);
      const areaKey = String(req.body?.area_key || locationLabel.split(',')[0] || '').trim().toLowerCase().slice(0, 80);
      const languageCode = String(req.body?.language_code || 'en-IN').trim().slice(0, 16);
      const attachToCaseId = req.body?.case_id ? String(req.body.case_id).trim() : null;
      const lat = req.body?.lat !== undefined && req.body?.lat !== '' ? Number(req.body.lat) : null;
      const lng = req.body?.lng !== undefined && req.body?.lng !== '' ? Number(req.body.lng) : null;
      const dueAtOverride = req.body?.due_at ? new Date(req.body.due_at) : null;

      if (!hasAudio && (!descriptionRaw || descriptionRaw.length < 5)) {
        return res.status(400).json({ error: 'Provide a voice note or description of at least 5 characters.' });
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

      // Deterministic classification (works 100% offline with zero AI!)
      const requestedDept = String(req.body?.department || '').trim();
      const classified = departmentById.has(requestedDept)
        ? { department: departmentById.get(requestedDept), confidence: 1.0 }
        : classifyByKeywords(description);
      const dept = classified.department || routingRules.departments[0];
      const category = String(req.body?.category || dept.short_name).trim().slice(0, 120);
      const hazard = detectHazard(description);
      const isHazard = Boolean(hazard) || req.body?.is_hazard === true || req.body?.is_hazard === 'true';

      // Optional photo validation/stripping outside lock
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
        const mergeNearby = req.body?.merge_nearby !== 'false' && req.body?.merge_nearby !== false;

        if (attachToCaseId) {
          const existing = store.cases.find((c) => c.id === attachToCaseId);
          if (!existing) { const e = new Error('Target case_id not found.'); e.statusCode = 404; throw e; }
          if (!isUserCaseParty(store, req.user, existing)) {
            const e = new Error('Cannot attach a report to another user’s private case.'); e.statusCode = 403; throw e;
          }
          caseRow = existing;
          attachedToExisting = true;
        } else if (mergeNearby && lat !== null && lng !== null) {
          // Race-proof merge: matches exact category + department + 250m radius!
          const nearby = findNearbyOpenCase(store, { lat, lng, department: dept.id, category, radiusMeters: 250 });
          if (nearby) {
            caseRow = nearby.caseRow;
            attachedToExisting = true;
          }
        }

        const now = clock.nowDate();
        if (!caseRow) {
          const slaHours = Number(dept.sla_hours) || 72;
          const dueAt = dueAtOverride || new Date(now.getTime() + slaHours * 3600 * 1000);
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
          appendCaseEvent(store, {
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

        appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: attachedToExisting ? 'report_attached' : 'report_created',
          fromStatus: caseRow.status,
          toStatus: caseRow.status,
          details: { report_id: report.id, has_photo: Boolean(photoRecord), has_voice_saved: Boolean(pendingVoice) }
        });

        saveStore(store);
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
        routing_source: 'keyword_fallback',
        ai_outage_saved: Boolean(result.pendingVoice),
        pending_voice: result.pendingVoice,
        safety_alert: hazard,
        case: result.caseView,
        report: { ...result.report, photo_url: result.photoRecord ? `/api/evidence/${result.photoRecord.id}` : null },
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
      return handleRouteError(res, err, 'POST /api/reports');
    }
  });

  // List caller-visible cases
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
        caseRow, toStatus, actor: req.user, eventType: 'status_changed', details: { note, actor_role: req.user.role }
      });
      saveStore(store);
      return res.json({ ok: true, event, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/transition');
    }
  });

  // Injection-resistant reply preview (never mutates case!)
  router.post('/cases/:id/replies/analyze', requireAuth, async (req, res) => {
    try {
      const message = String(req.body?.message || '').trim();
      if (!message) return res.status(400).json({ error: 'Reply message is required.' });
      const analysis = await analyzeDepartmentReply(message, { callModelFn: callReplyModel });
      return res.json({ ok: true, analysis });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/replies/analyze');
    }
  });

  // Agreed API #3: POST /api/cases/:id/replies (injection-resistant, zero tools, never closes!)
  router.post('/cases/:id/replies', requireRole('officer', 'admin'), writeLimiter, async (req, res) => {
    try {
      const requestedLabel = req.body?.reply_label ? String(req.body.reply_label).trim().toLowerCase() : null;
      const message = String(req.body?.message || '').trim();
      const isSimulated = req.body?.is_simulated !== false && req.body?.is_simulated !== 'false';

      if (!message || message.length < 3) {
        return res.status(400).json({ error: 'Reply message is required.' });
      }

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
      if (!analysis.injection_detected && targetStatus && caseRow.status !== targetStatus) {
        transitionCaseStatus(store, {
          caseRow,
          toStatus: targetStatus,
          actor: req.user,
          eventType: 'department_reply',
          details: { reply_id: reply.id, reply_label: analysis.label, is_simulated: isSimulated }
        });
      } else {
        appendCaseEvent(store, {
          caseId: caseRow.id,
          actorId: req.user.id,
          eventType: analysis.injection_detected ? 'prompt_injection_blocked' : 'department_reply',
          fromStatus: caseRow.status,
          toStatus: caseRow.status,
          details: { reply_id: reply.id, reply_label: analysis.label, injection_detected: analysis.injection_detected, is_simulated: isSimulated }
        });
      }

      saveStore(store);
      return res.status(201).json({ ok: true, reply, analysis, case: sanitizeCaseForResponse(store, caseRow) });
    } catch (err) {
      return handleRouteError(res, err, 'POST /api/cases/:id/replies');
    }
  });

  // Agreed API #4: POST /api/cases/:id/evidence
  router.post('/cases/:id/evidence', requireAuth, writeLimiter, parseOptionalMedia, (req, res) => {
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
        created_at: clock.nowIso()
      };
      store.evidence_photos.push(photoRecord);

      appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: req.user.id,
        eventType: isReused ? 'reused_photo_flagged' : 'evidence_uploaded',
        fromStatus: caseRow.status,
        toStatus: caseRow.status,
        details: { evidence_id: photoRecord.id, kind, sha256_hash: sanitized.sha256Hash, is_reused: isReused, metadata_stripped: sanitized.metadataStripped }
      });

      if (stillUnresolved && caseRow.status === 'claimed_fixed') {
        transitionCaseStatus(store, {
          caseRow, toStatus: 'reopened', actor: req.user, eventType: 'reopened_with_evidence',
          details: { evidence_id: photoRecord.id, note: String(req.body?.note || 'Problem remains').slice(0, 300) }
        });
      }

      saveStore(store);
      return res.status(201).json({
        ok: true,
        evidence: {
          id: photoRecord.id, case_id: photoRecord.case_id, mime_type: photoRecord.mime_type,
          size_bytes: photoRecord.size_bytes, sha256_hash: photoRecord.sha256_hash, kind: photoRecord.kind,
          is_reused: photoRecord.is_reused, metadata_stripped: photoRecord.metadata_stripped,
          url: `/api/evidence/${photoRecord.id}`, created_at: photoRecord.created_at
        },
        case: sanitizeCaseForResponse(store, caseRow)
      });
    } catch (err) {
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

  // Manual escalation (idempotent email key)
  router.post('/cases/:id/escalate', requireAuth, writeLimiter, (req, res) => {
    try {
      const store = loadStore();
      const caseRow = store.cases.find((c) => c.id === req.params.id || c.ticket_code === req.params.id);
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
      if (!isUserCaseParty(store, req.user, caseRow)) {
        return res.status(403).json({ error: 'Forbidden.' });
      }
      const { event } = transitionCaseStatus(store, {
        caseRow, toStatus: 'escalated', actor: req.user,
        bypassRole: req.user.id === caseRow.owner_id,
        eventType: 'manual_escalation',
        details: { reason: String(req.body?.reason || 'Citizen escalated case').slice(0, 300) }
      });
      const emailRecord = queueTestEmail({
        caseId: caseRow.id,
        idempotencyKey: `manual-escalate:${caseRow.id}:${caseRow.due_at || 'nodue'}`,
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

  // Agreed API #5: GET /api/hazards (public-safe, zero PII)
  router.get('/hazards', (req, res) => {
    const store = loadStore();
    const area = String(req.query.area || '').trim().toLowerCase();
    const lat = req.query.lat !== undefined && req.query.lat !== '' ? Number(req.query.lat) : null;
    const lng = req.query.lng !== undefined && req.query.lng !== '' ? Number(req.query.lng) : null;
    const radiusKm = Math.max(0.5, Math.min(50, Number(req.query.radius_km) || 5));

    const hazards = store.cases
      .filter((c) => c.is_hazard && c.status !== 'verified_fixed')
      .filter((c) => !area || String(c.area_key || '').includes(area) || String(c.location_label || '').toLowerCase().includes(area))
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
      if (req.body?.mesh_points) {
        meshPoints = typeof req.body.mesh_points === 'string'
          ? JSON.parse(req.body.mesh_points)
          : req.body.mesh_points;
      }

      const savedVideo = req.file ? saveScanVideo(req.file) : null;
      if (!savedVideo && !Array.isArray(meshPoints)) {
        return res.status(400).json({ error: 'Upload a short footpath "video" file or supply "mesh_points" [[x,y,z], ...].' });
      }

      const metrics = Array.isArray(meshPoints) ? analyzePointCloud(meshPoints, { kind, scaleFactor }) : null;
      const colmapReady = hasColmap();
      const engine = metrics
        ? (String(req.body?.engine || '').toLowerCase() === 'colmap_gpu' && colmapReady ? 'colmap_gpu' : 'pointcloud_analyzer')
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

  // 2) Ghost Camera (overlay reference + OpenCV ORB/RANSAC spot matcher with JS fallback)
  router.post('/cases/:id/ghost-match', requireAuth, writeLimiter, parseOptionalMedia, (req, res) => {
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
      const match = verifySameSpot(origBytes, sanitized.buffer);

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

  router.post('/iot/drains/check-heartbeat', (_req, res) => {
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

  // 4) Anonymous "Me too" (Semaphore-compatible zero-knowledge proof; NO login, NO IP logging!)
  router.post('/zk/register-commitment', requireAuth, writeLimiter, (req, res) => {
    const commitment = String(req.body?.identity_commitment || '').trim();
    if (!commitment || commitment.length < 16 || commitment.length > 256) {
      return res.status(400).json({ error: 'Valid identity_commitment (16-256 chars) is required.' });
    }
    const store = loadStore();
    if (!Array.isArray(store.zk_commitments)) store.zk_commitments = [];
    // PRIVACY: store ONLY the cryptographic commitment — NEVER pair with req.user.id!
    if (!store.zk_commitments.includes(commitment)) {
      store.zk_commitments.push(commitment);
      saveStore(store);
    }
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
    if (!caseRow) return res.status(404).json({ error: 'Case not found.' });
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
      if (!caseRow) return res.status(404).json({ error: 'Case not found.' });

      const verified = await verifyAnonymousSupportProof({
        store,
        caseId: caseRow.id,
        payload: req.body || {}
      });

      if (!Array.isArray(store.metoo_nullifiers)) store.metoo_nullifiers = [];
      // Store ONLY minimal zero-PII record (no user_id, no IP, no User-Agent!)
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
    const depotIn = req.body?.depot || {};
    const depot = {
      lat: Number.isFinite(Number(depotIn.lat)) ? Number(depotIn.lat) : 22.5726,
      lng: Number.isFinite(Number(depotIn.lng)) ? Number(depotIn.lng) : 88.3639,
      label: String(depotIn.label || 'City Depot').slice(0, 80)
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
