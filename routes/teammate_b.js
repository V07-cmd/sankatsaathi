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

  return router;
}

module.exports = { createTeammateBRouter, detectHazard };
