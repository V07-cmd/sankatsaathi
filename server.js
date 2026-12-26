'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');

const { lookupAsset, getAssetById, getAssetHotspots } = require('./lib/assets');
const {
  readComplaints,
  classifyDepartment,
  detectEmergencyOverride,
  parseGeoInput,
  findMatchingCluster,
  computePriority,
  saveComplaint,
  updateComplaint,
  syncClusterCounts,
  getComplaintById,
  listComplaints
} = require('./lib/clustering');
const {
  selectEscalationStage,
  buildCompactLlmPayload,
  shouldInvokeLLM,
  buildDeterministicNotice
} = require('./lib/escalation');
const { isSmtpConfigured, dispatchNotice, listOutbox } = require('./lib/outbox');
const {
  getConfig: getSarvamConfig,
  isApiKeyConfigured,
  callSarvamSTT,
  callSarvamVision,
  callSarvamLLM,
  callSarvamTTS
} = require('./lib/sarvam');
const {
  readSignals,
  scanGoogleNewsSignals,
  ingestCommunitySignals,
  listSignals
} = require('./lib/signals');
const { handleChatTurn } = require('./lib/chatbot');
const { buildFeed, voteFeedItem, addFeedComment, createFeedPost } = require('./lib/feed');
const {
  registerUser,
  loginUser,
  getUserFromRequest,
  setSessionCookie,
  clearSessionCookie
} = require('./lib/auth');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// ---------------------------------------------------------------------------
// Load Routing Matrix
// ---------------------------------------------------------------------------
const ROUTING_RULES_PATH = path.join(__dirname, 'routing_rules.json');
const routingRules = JSON.parse(fs.readFileSync(ROUTING_RULES_PATH, 'utf8'));
const departmentById = new Map(routingRules.departments.map((d) => [d.id, d]));

const LANGUAGE_MAP = {
  'hi-IN': { name: 'Hindi / Hinglish', scriptHint: 'Devanagari or easy Hindi' },
  'bn-IN': { name: 'Bengali', scriptHint: 'Bengali script (বাংলা)' },
  'en-IN': { name: 'English (India)', scriptHint: 'Clear Indian English' }
};

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use(cors());
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function generateTicketId() {
  const year = new Date().getFullYear();
  const suffix = crypto.randomInt(1000, 9999);
  return `SS-${year}-${suffix}`;
}

function generateClusterId() {
  return `CL-${crypto.randomInt(10000, 99999)}`;
}

function normalizeLanguageCode(code, fallback = 'en-IN') {
  return LANGUAGE_MAP[code] ? code : fallback;
}

function estimateAffectedCitizens(trafficCount, emergencyOverride) {
  const base = Math.max(1, trafficCount) * 18;
  return emergencyOverride ? Math.max(base, 120) : base;
}

function parseBooleanFlag(value) {
  if (typeof value === 'boolean') return value;
  const s = String(value || '').toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function buildCompactLlmMessages(compactPayload, languageCode) {
  const langMeta = LANGUAGE_MAP[languageCode] || LANGUAGE_MAP['hi-IN'];
  const stage = compactPayload.stage;

  const schemaFields = [
    '  "subject": "Formal subject line citing ticket ID and asset ID",',
    '  "letter": "Targeted formal civic notice/letter matching the requested stage tone and citing exact numbers (traffic, repeat failures, contractor, SLA).",',
    `  "regional_summary": "2-3 concise sentences in ${langMeta.name} (${langMeta.scriptHint}).",`,
    `  "voice_confirmation": "1 short spoken sentence in ${langMeta.name} (${langMeta.scriptHint})."`
  ];
  if (stage === 4) {
    schemaFields.push('  "rti_application": "Formal RTI Act 2005 Section 6(1) draft requesting contractor/maintenance payment records and sign-offs.",');
    schemaFields.push('  "public_alert": "Crisp public/media accountability alert draft."');
  }

  const systemPrompt = [
    'You are SankatSaathi, a low-token civic grievance drafter for India.',
    'Routing, clustering, asset lookup, priority, and stage are already computed.',
    'Generate ONLY the targeted message for the given escalation stage. Return strict JSON only.',
    '{',
    schemaFields.join('\n'),
    '}'
  ].join('\n');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: JSON.stringify(compactPayload) }
  ];
}

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  const cfg = getSarvamConfig();
  res.json({
    ok: true,
    service: 'SankatSaathi API',
    version: routingRules.version,
    sarvam_key_configured: isApiKeyConfigured(),
    smtp_configured: isSmtpConfigured(),
    models: {
      stt: cfg.sttModel,
      vision: cfg.visionModel,
      llm: cfg.llmModel,
      tts: cfg.ttsModel
    },
    counts: {
      departments: routingRules.departments.length,
      assets: getAssetHotspots().length,
      complaints: readComplaints().length,
      signals: readSignals().length,
      outbox: listOutbox().length
    }
  });
});

app.get('/api/rules', (req, res) => {
  res.json(routingRules);
});

// ---------------------------------------------------------------------------
// Intro Media Availability Status (avoids noisy 404s before media is built)
// ---------------------------------------------------------------------------
app.get('/api/media/status', (req, res) => {
  const mediaDir = path.join(__dirname, 'public', 'media');
  const entDir = path.join(mediaDir, 'entities');
  const has = (name) => fs.existsSync(path.join(mediaDir, name));
  const entities = fs.existsSync(entDir)
    ? fs.readdirSync(entDir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).map((f) => `/media/entities/${f}`)
    : [];
  res.json({
    civic_montage: has('civic_montage.mp4'),
    justice_montage: has('justice_montage.mp4'),
    theme: has('theme.mp3'),
    dark_metal: has('dark_metal.mp3'),
    intro_narration: has('intro_narration.mp3'),
    intro_cues: has('intro_cues.json'),
    entities
  });
});

// ---------------------------------------------------------------------------
// Secure Auth Endpoints (Salted scrypt + HMAC HttpOnly Session Cookie)
// ---------------------------------------------------------------------------
app.post('/api/auth/register', (req, res) => {
  try {
    const user = registerUser(req.body || {});
    setSessionCookie(res, user.user_id);
    return res.status(201).json({ ok: true, user });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || 'Registration failed.' });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    const user = loginUser(req.body || {});
    setSessionCookie(res, user.user_id);
    return res.json({ ok: true, user });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || 'Login failed.' });
  }
});

app.get('/api/auth/me', (req, res) => {
  const user = getUserFromRequest(req);
  if (!user) return res.status(401).json({ authenticated: false, user: null });
  return res.json({ authenticated: true, user });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res);
  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Local Dev API Key Config Endpoints (localhost-only, masked responses)
// ---------------------------------------------------------------------------
function isLoopbackRequest(req) {
  const ip = String(req.socket?.remoteAddress || req.ip || '').trim();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s || s === 'your_sarvam_api_key_here' || s === 'your_sarvam_api_subscription_key_here') {
    return null;
  }
  if (s.length <= 8) return '****';
  return `${s.slice(0, 3)}...${s.slice(-4)}`;
}

function sanitizeEnvValue(val) {
  return String(val ?? '').replace(/[\r\n]/g, '').trim();
}

function upsertEnvFile(updates) {
  const envPath = path.join(__dirname, '.env');
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  const handled = new Set();

  const nextLines = lines.map((line) => {
    const match = line.match(/^([A-Z0-9_]+)\s*=/);
    if (match && Object.prototype.hasOwnProperty.call(updates, match[1])) {
      handled.add(match[1]);
      return `${match[1]}=${sanitizeEnvValue(updates[match[1]])}`;
    }
    return line;
  });

  for (const [key, value] of Object.entries(updates)) {
    if (!handled.has(key)) {
      nextLines.push(`${key}=${sanitizeEnvValue(value)}`);
    }
  }

  fs.writeFileSync(envPath, nextLines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n', 'utf8');
}

app.get('/api/config', (req, res) => {
  if (!isLoopbackRequest(req)) {
    return res.status(403).json({ error: 'Dev key configuration is restricted to localhost.' });
  }
  const cfg = getSarvamConfig();
  return res.json({
    sarvam_key_configured: isApiKeyConfigured(),
    sarvam_key_preview: maskSecret(process.env.SARVAM_API_KEY),
    sarvam_base_url: cfg.baseUrl,
    models: {
      stt: cfg.sttModel,
      vision: cfg.visionModel,
      llm: cfg.llmModel,
      tts: cfg.ttsModel,
      tts_speaker: cfg.ttsSpeaker
    },
    smtp: {
      configured: isSmtpConfigured(),
      host: process.env.SMTP_HOST || '',
      port: process.env.SMTP_PORT || '587',
      user_preview: maskSecret(process.env.SMTP_USER),
      from: process.env.SMTP_FROM || ''
    }
  });
});

app.post('/api/config', (req, res) => {
  if (!isLoopbackRequest(req)) {
    return res.status(403).json({ error: 'Dev key configuration is restricted to localhost.' });
  }

  const body = req.body || {};
  const allowedMap = {
    sarvam_api_key: 'SARVAM_API_KEY',
    sarvam_base_url: 'SARVAM_BASE_URL',
    stt_model: 'SARVAM_STT_MODEL',
    vision_model: 'SARVAM_VISION_MODEL',
    llm_model: 'SARVAM_LLM_MODEL',
    tts_model: 'SARVAM_TTS_MODEL',
    tts_speaker: 'SARVAM_TTS_SPEAKER',
    smtp_host: 'SMTP_HOST',
    smtp_port: 'SMTP_PORT',
    smtp_user: 'SMTP_USER',
    smtp_pass: 'SMTP_PASS',
    smtp_from: 'SMTP_FROM'
  };

  const updates = {};
  for (const [field, envKey] of Object.entries(allowedMap)) {
    if (body[field] === undefined || body[field] === null) continue;
    const clean = sanitizeEnvValue(body[field]);
    // Do not overwrite an existing secret with an empty string
    if (!clean && (envKey === 'SARVAM_API_KEY' || envKey === 'SMTP_PASS' || envKey === 'SMTP_USER')) {
      continue;
    }
    updates[envKey] = clean;
    process.env[envKey] = clean;
  }

  const persist = body.persist !== undefined ? parseBooleanFlag(body.persist) : true;
  if (persist && Object.keys(updates).length > 0) {
    upsertEnvFile(updates);
  }

  const cfg = getSarvamConfig();
  return res.json({
    ok: true,
    persisted_to_env: persist && Object.keys(updates).length > 0,
    updated_keys: Object.keys(updates),
    sarvam_key_configured: isApiKeyConfigured(),
    sarvam_key_preview: maskSecret(process.env.SARVAM_API_KEY),
    smtp_configured: isSmtpConfigured(),
    models: {
      stt: cfg.sttModel,
      vision: cfg.visionModel,
      llm: cfg.llmModel,
      tts: cfg.ttsModel,
      tts_speaker: cfg.ttsSpeaker
    }
  });
});

app.post('/api/config/test', async (req, res) => {
  if (!isLoopbackRequest(req)) {
    return res.status(403).json({ error: 'Dev key test is restricted to localhost.' });
  }
  const body = req.body || {};
  const cfg = getSarvamConfig();
  const key = sanitizeEnvValue(body.sarvam_api_key || cfg.apiKey);
  const baseUrl = sanitizeEnvValue(body.sarvam_base_url || cfg.baseUrl).replace(/\/$/, '');
  const model = sanitizeEnvValue(body.llm_model || cfg.llmModel);

  if (!key || key === 'your_sarvam_api_key_here') {
    return res.status(400).json({ ok: false, error: 'Enter a Sarvam API key first.' });
  }

  try {
    const r = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'api-subscription-key': key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with: OK' }],
        max_tokens: 12
      })
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      return res.status(r.status === 401 || r.status === 403 ? 401 : 502).json({
        ok: false,
        status: r.status,
        error: txt.slice(0, 220) || `HTTP ${r.status}`
      });
    }
    return res.json({
      ok: true,
      base_url: baseUrl,
      model,
      key_preview: maskSecret(key)
    });
  } catch (err) {
    return res.status(502).json({ ok: false, error: err.message });
  }
});

app.get('/api/assets', (req, res) => {
  const { department, ward, asset_id, hotspot } = req.query;
  const assets = getAssetHotspots({ department, ward, asset_id, hotspot });
  res.json({
    count: assets.length,
    hotspots: assets.filter((a) => a.is_hotspot).length,
    assets
  });
});

app.get('/api/complaints', (req, res) => {
  const { status, priority, department, ward } = req.query;
  const complaints = listComplaints({ status, priority, department, ward });
  res.json({
    count: complaints.length,
    complaints
  });
});

app.get('/api/outbox', (req, res) => {
  const { ticket_id, department, stage, type } = req.query;
  const items = listOutbox({ ticket_id, department, stage, type });
  res.json({
    count: items.length,
    dispatch_mode: isSmtpConfigured() ? 'smtp_or_simulated' : 'simulated',
    outbox: items
  });
});

// ---------------------------------------------------------------------------
// Civic Signal Scanner Endpoints (Zero-Token 3-Layer Anti-Hallucination)
// ---------------------------------------------------------------------------
app.get('/api/signals', (req, res) => {
  const { department, location, source_type } = req.query;
  const signals = listSignals({ department, location, source_type });
  res.json({
    count: signals.length,
    llm_calls: 0,
    signals
  });
});

// ---------------------------------------------------------------------------
// Zero-Token Reddit-Style Civic Feed Endpoints
// ---------------------------------------------------------------------------
app.get('/api/feed', (req, res) => {
  const { sort, community } = req.query;
  return res.json(buildFeed({ sort, community }));
});

app.post('/api/feed/post', (req, res) => {
  try {
    const result = createFeedPost(req.body || {}, routingRules);
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || 'Could not create post.' });
  }
});

app.post('/api/feed/:id/vote', (req, res) => {
  try {
    const delta = req.body?.delta !== undefined ? Number(req.body.delta) : 1;
    return res.json(voteFeedItem(req.params.id, delta));
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || 'Vote failed.' });
  }
});

app.post('/api/feed/:id/comment', (req, res) => {
  try {
    const { author, text } = req.body || {};
    return res.status(201).json(addFeedComment(req.params.id, { author, text }));
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || 'Comment failed.' });
  }
});

app.post('/api/signals/scan', async (req, res) => {
  try {
    const { location, city, queries, limit_per_query, boost_clusters } = req.body || {};
    const result = await scanGoogleNewsSignals({
      location,
      city,
      queries,
      limitPerQuery: limit_per_query,
      boostClusters: boost_clusters !== undefined ? parseBooleanFlag(boost_clusters) : true,
      routingRules
    });
    return res.json(result);
  } catch (err) {
    console.error('[POST /api/signals/scan Error]', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Signal scan failed.' });
  }
});

app.post('/api/signals/ingest', (req, res) => {
  try {
    const { text, posts, location, city, source_url, source_type, boost_clusters } = req.body || {};
    const result = ingestCommunitySignals({
      text,
      posts,
      location,
      city,
      source_url,
      source_type,
      boostClusters: boost_clusters !== undefined ? parseBooleanFlag(boost_clusters) : true,
      routingRules
    });
    return res.json(result);
  } catch (err) {
    console.error('[POST /api/signals/ingest Error]', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Signal ingest failed.' });
  }
});

// ---------------------------------------------------------------------------
// Reusable Core Pipelines (shared by /api/report, /api/escalate, and /api/chat)
// ---------------------------------------------------------------------------
async function processComplaintReport({
  audioFile = null,
  photoFile = null,
  rawText = '',
  sttTranscriptInput = '',
  location = 'Location not specified',
  explicitAssetId = null,
  wardInput = '',
  languageCode = 'hi-IN',
  geoInput = null,
  forceLlm = false,
  skipTts = false
}) {
  // Step 1a: Optional Voice -> Text (Sarvam Saaras STT)
  let sttTranscript = (sttTranscriptInput || '').trim();
  let detectedLanguage = null;
  if (audioFile) {
    if (!isApiKeyConfigured()) {
      const err = new Error('SARVAM_API_KEY is not configured. Voice STT requires a live key in .env.');
      err.statusCode = 503;
      throw err;
    }
    const sttResult = await callSarvamSTT(audioFile, location);
    sttTranscript = sttResult.transcript;
    detectedLanguage = sttResult.detected_language_code;
  }

  // Step 1b: Optional Photo -> Sarvam Vision (graceful fallback if unavailable)
  const visionResult = await callSarvamVision(photoFile, location);
  const visionCue = [
    ...(visionResult.extracted_ids || []),
    visionResult.summary || '',
    ...(visionResult.hazards || [])
  ]
    .filter(Boolean)
    .join(' ');

  const combinedComplaint = [rawText, sttTranscript].filter(Boolean).join('\n').trim();
  if (!combinedComplaint) {
    const err = new Error('Could not extract any complaint text. Please speak clearly or provide text.');
    err.statusCode = 422;
    throw err;
  }

  // Step 2: Zero-token deterministic classification, asset lookup, emergency check, clustering, scoring
  const classification = classifyDepartment(`${combinedComplaint} ${location} ${visionCue}`, routingRules);
  const matchedDept = classification.department;

  const assetLookup = lookupAsset({
    departmentId: matchedDept.id,
    text: combinedComplaint,
    location,
    geo: geoInput,
    assetId: explicitAssetId || visionResult.extracted_ids?.[0] || null,
    visionHint: visionCue
  });
  const matchedAsset = assetLookup.asset;
  const repeatFailureCount = matchedAsset?.repeat_failure_count || 0;
  const resolvedGeo = geoInput || matchedAsset?.geo || null;
  const resolvedWard = matchedAsset?.ward || wardInput || 'Unspecified';
  const resolvedLocality = matchedAsset?.locality || location;

  const emergency = detectEmergencyOverride(`${combinedComplaint} ${visionCue}`);

  const existingComplaints = readComplaints();
  const clusterMatch = findMatchingCluster(existingComplaints, {
    departmentId: matchedDept.id,
    assetId: matchedAsset?.asset_id || null,
    locality: resolvedLocality,
    ward: resolvedWard,
    geo: resolvedGeo
  });

  const clusterId = clusterMatch.cluster_root?.cluster_id || generateClusterId();
  const trafficCount = clusterMatch.cluster_root
    ? (Number(clusterMatch.cluster_root.traffic_count) || 1) + 1
    : 1;
  const externalSignalCount = Number(clusterMatch.cluster_root?.external_signal_count) || 0;
  const affectedCitizens = estimateAffectedCitizens(trafficCount, emergency.is_emergency);

  const priority = computePriority({
    trafficCount,
    repeatFailureCount,
    emergencyOverride: emergency.is_emergency,
    highUrgencyMatch: classification.high_urgency_match
  });

  const stageDecision = selectEscalationStage({
    trafficCount,
    repeatFailureCount,
    priorityLevel: priority.priority_level,
    emergencyOverride: emergency.is_emergency
  });

  const ticketId = generateTicketId();
  const createdAt = new Date().toISOString();

  if (clusterMatch.cluster_root) {
    syncClusterCounts(clusterId, trafficCount, affectedCitizens, priority);
  }

  // Step 3: Conditional low-token Sarvam LLM call (skips LLM for low-traffic non-emergency Stage 1)
  const fallbackNotice = buildDeterministicNotice({
    ticketId,
    createdAt,
    complaintText: combinedComplaint,
    location,
    department: matchedDept,
    asset: matchedAsset,
    trafficCount,
    affectedCitizens,
    priorityLevel: priority.priority_level,
    emergencyReasons: emergency.reasons,
    stage: stageDecision.stage,
    languageCode
  });

  const compactPayload = buildCompactLlmPayload({
    ticketId,
    complaintText: combinedComplaint,
    location,
    department: matchedDept,
    asset: matchedAsset,
    trafficCount,
    affectedCitizens,
    priorityScore: priority.priority_score,
    priorityLevel: priority.priority_level,
    emergencyReasons: emergency.reasons,
    stage: stageDecision.stage,
    languageCode
  });

  const llmAllowed = shouldInvokeLLM({
    stage: stageDecision.stage,
    priorityLevel: priority.priority_level,
    emergencyOverride: emergency.is_emergency,
    forceLlm,
    hasApiKey: isApiKeyConfigured()
  });

  let notice = { ...fallbackNotice };
  let llmUsed = false;
  let llmUsage = null;
  let llmFallbackReason = llmAllowed ? null : isApiKeyConfigured() ? 'low_traffic_stage_1_queued' : 'api_key_not_configured';

  if (llmAllowed) {
    try {
      const llmOut = await callSarvamLLM(buildCompactLlmMessages(compactPayload, languageCode));
      const p = llmOut.parsed || {};
      notice = {
        ...fallbackNotice,
        subject: (p.subject || fallbackNotice.subject).trim(),
        letter: (p.letter || fallbackNotice.letter).trim(),
        rti_application: p.rti_application || fallbackNotice.rti_application || null,
        public_alert: p.public_alert || fallbackNotice.public_alert || null,
        regional_summary: (p.regional_summary || fallbackNotice.regional_summary).trim(),
        voice_confirmation: (p.voice_confirmation || fallbackNotice.voice_confirmation).trim()
      };
      llmUsed = true;
      llmUsage = llmOut.usage;
    } catch (err) {
      console.warn(`[Sarvam LLM Fallback] ${err.message}`);
      llmFallbackReason = err.message;
    }
  }

  const isQueued = stageDecision.stage === 1 && !emergency.is_emergency && priority.priority_level === 'LOW';
  const status = isQueued ? 'Queued' : stageDecision.stage >= 3 ? 'Escalated' : 'Submitted';

  const record = {
    ticket_id: ticketId,
    cluster_id: clusterId,
    cluster_match_reason: clusterMatch.match_reason,
    created_at: createdAt,
    status,
    language_code: languageCode,
    detected_language_code: detectedLanguage,
    location,
    ward: resolvedWard,
    locality: resolvedLocality,
    geo: resolvedGeo,
    raw_text: rawText,
    transcript: sttTranscript,
    has_photo: Boolean(photoFile),
    vision: visionResult,
    department_id: matchedDept.id,
    department_name: matchedDept.name,
    classification_confidence: classification.confidence,
    matched_keywords: classification.matched_keywords,
    asset_id: matchedAsset?.asset_id || null,
    asset_match_method: assetLookup.match_method,
    repeat_failure_count: repeatFailureCount,
    traffic_count: trafficCount,
    external_signal_count: externalSignalCount,
    affected_citizens: affectedCitizens,
    emergency_override: emergency.is_emergency,
    emergency_reasons: emergency.reasons,
    priority_score: priority.priority_score,
    priority_level: priority.priority_level,
    escalation_stage: stageDecision.stage,
    escalation_stage_name: stageDecision.meta.name,
    escalation_reason: stageDecision.reason,
    recipient: notice.recipient,
    subject: notice.subject,
    english_letter: notice.letter,
    rti_application: notice.rti_application,
    public_alert: notice.public_alert,
    escalation_history: [
      {
        stage: stageDecision.stage,
        at: createdAt,
        reason: stageDecision.reason,
        recipient_name: notice.recipient.name,
        recipient_email: notice.recipient.email
      }
    ]
  };
  saveComplaint(record);

  const outboxEntries = [];
  outboxEntries.push(
    await dispatchNotice({
      ticket_id: ticketId,
      department_id: matchedDept.id,
      asset_id: matchedAsset?.asset_id || null,
      ward: resolvedWard,
      stage: stageDecision.stage,
      type: isQueued ? 'queued' : stageDecision.stage >= 3 ? 'escalation' : 'notice',
      recipient_name: notice.recipient.name,
      recipient_role: notice.recipient.role,
      recipient_email: notice.recipient.email,
      subject: notice.subject,
      body: notice.letter
    })
  );

  if (stageDecision.stage === 4 && notice.rti_application) {
    outboxEntries.push(
      await dispatchNotice({
        ticket_id: ticketId,
        department_id: matchedDept.id,
        asset_id: matchedAsset?.asset_id || null,
        ward: resolvedWard,
        stage: 4,
        type: 'rti_application',
        recipient_name: `PIO, ${matchedDept.short_name}`,
        recipient_role: 'Public Information Officer',
        recipient_email: matchedAsset?.supervising_officer?.email || 'pio@municipality.gov.in',
        subject: `RTI Act 2005 Application — ${ticketId} (${matchedAsset?.asset_id || resolvedLocality})`,
        body: notice.rti_application
      })
    );
  }

  if (stageDecision.stage === 4 && notice.public_alert) {
    outboxEntries.push(
      await dispatchNotice({
        ticket_id: ticketId,
        department_id: matchedDept.id,
        asset_id: matchedAsset?.asset_id || null,
        ward: resolvedWard,
        stage: 4,
        type: 'public_alert',
        recipient_name: 'Public / Local Media Feed',
        recipient_role: 'Public Accountability Broadcast',
        recipient_email: '',
        subject: `Public Alert — ${matchedAsset?.asset_id || resolvedLocality} (${ticketId})`,
        body: notice.public_alert
      })
    );
  }

  const ttsResult = skipTts
    ? { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true }
    : await callSarvamTTS(notice.voice_confirmation, languageCode, routingRules.supported_languages);

  const cfg = getSarvamConfig();
  return {
    ticket_id: ticketId,
    cluster_id: clusterId,
    cluster_match_reason: clusterMatch.match_reason,
    created_at: createdAt,
    status,
    language_code: languageCode,
    detected_language_code: detectedLanguage,
    location,
    ward: resolvedWard,
    locality: resolvedLocality,
    department_id: matchedDept.id,
    routed_authority: {
      id: matchedDept.id,
      name: matchedDept.name,
      short_name: matchedDept.short_name,
      regional_name: matchedDept.regional_names[languageCode] || matchedDept.name,
      sla_hours: matchedDept.sla_hours,
      escalation_target: matchedDept.escalation_target,
      helpline: matchedDept.helpline,
      portal_hint: matchedDept.portal_hint,
      accent: matchedDept.accent
    },
    asset: matchedAsset,
    asset_match_method: assetLookup.match_method,
    traffic_count: trafficCount,
    external_signal_count: externalSignalCount,
    affected_citizens: affectedCitizens,
    repeat_failure_count: repeatFailureCount,
    emergency_override: emergency.is_emergency,
    emergency_reasons: emergency.reasons,
    priority_score: priority.priority_score,
    priority_level: priority.priority_level,
    escalation_stage: stageDecision.stage,
    escalation_stage_name: stageDecision.meta.name,
    escalation_reason: stageDecision.reason,
    recipient: notice.recipient,
    subject: notice.subject,
    english_letter: notice.letter,
    rti_application: notice.rti_application,
    public_alert: notice.public_alert,
    regional_summary: notice.regional_summary,
    voice_confirmation: notice.voice_confirmation,
    vision: visionResult,
    outbox_entries: outboxEntries.map((e) => ({
      outbox_id: e.outbox_id,
      type: e.type,
      recipient_email: e.recipient_email,
      dispatch_mode: e.dispatch_mode
    })),
    audio_base64: ttsResult.audio_base64,
    audio_mime: ttsResult.audio_mime || 'audio/wav',
    tts_fallback: ttsResult.tts_fallback,
    pipeline_meta: {
      stt_used: Boolean(audioFile),
      stt_model: audioFile ? cfg.sttModel : null,
      vision_used: Boolean(visionResult.vision_used),
      llm_used: llmUsed,
      llm_model: llmUsed ? cfg.llmModel : null,
      llm_fallback_reason: llmFallbackReason,
      llm_usage: llmUsage,
      compact_context_chars: JSON.stringify(compactPayload).length,
      tts_model: skipTts ? null : cfg.ttsModel
    }
  };
}

async function processEscalation({
  ticket_id,
  target_stage,
  language_code,
  force_llm = false,
  skip_tts = false
}) {
  const stored = getComplaintById(ticket_id);
  if (!stored) {
    const err = new Error(`Complaint ticket ${ticket_id} not found.`);
    err.statusCode = 404;
    throw err;
  }

  const dept = departmentById.get(stored.department_id) || routingRules.departments[0];
  const asset = stored.asset_id ? getAssetById(stored.asset_id) : null;
  const langCode = normalizeLanguageCode(language_code || stored.language_code);

  const stageDecision = selectEscalationStage({
    trafficCount: stored.traffic_count || 1,
    repeatFailureCount: stored.repeat_failure_count || asset?.repeat_failure_count || 0,
    priorityLevel: stored.priority_level || 'MEDIUM',
    emergencyOverride: Boolean(stored.emergency_override),
    currentStage: stored.escalation_stage || 1,
    requestedStage: target_stage !== undefined ? target_stage : null,
    isManualEscalation: true
  });

  const escalatedAt = new Date().toISOString();
  const complaintText = [stored.raw_text, stored.transcript].filter(Boolean).join('\n') || stored.subject || 'Civic issue';

  const fallbackNotice = buildDeterministicNotice({
    ticketId: stored.ticket_id,
    createdAt: escalatedAt,
    complaintText,
    location: stored.location,
    department: dept,
    asset,
    trafficCount: stored.traffic_count || 1,
    affectedCitizens: stored.affected_citizens || 18,
    priorityLevel: stored.priority_level || 'MEDIUM',
    emergencyReasons: stored.emergency_reasons || [],
    stage: stageDecision.stage,
    languageCode: langCode
  });

  const compactPayload = buildCompactLlmPayload({
    ticketId: stored.ticket_id,
    complaintText,
    location: stored.location,
    department: dept,
    asset,
    trafficCount: stored.traffic_count || 1,
    affectedCitizens: stored.affected_citizens || 18,
    priorityScore: stored.priority_score || 50,
    priorityLevel: stored.priority_level || 'MEDIUM',
    emergencyReasons: stored.emergency_reasons || [],
    stage: stageDecision.stage,
    languageCode: langCode
  });

  const llmAllowed = shouldInvokeLLM({
    stage: stageDecision.stage,
    priorityLevel: stored.priority_level,
    emergencyOverride: stored.emergency_override,
    forceLlm: force_llm,
    hasApiKey: isApiKeyConfigured()
  });

  let notice = { ...fallbackNotice };
  let llmUsed = false;
  let llmUsage = null;
  let llmFallbackReason = llmAllowed ? null : 'api_key_not_configured';

  if (llmAllowed) {
    try {
      const llmOut = await callSarvamLLM(buildCompactLlmMessages(compactPayload, langCode));
      const p = llmOut.parsed || {};
      notice = {
        ...fallbackNotice,
        subject: (p.subject || fallbackNotice.subject).trim(),
        letter: (p.letter || fallbackNotice.letter).trim(),
        rti_application: p.rti_application || fallbackNotice.rti_application || null,
        public_alert: p.public_alert || fallbackNotice.public_alert || null,
        regional_summary: (p.regional_summary || fallbackNotice.regional_summary).trim(),
        voice_confirmation: (p.voice_confirmation || fallbackNotice.voice_confirmation).trim()
      };
      llmUsed = true;
      llmUsage = llmOut.usage;
    } catch (err) {
      console.warn(`[Sarvam Escalate LLM Fallback] ${err.message}`);
      llmFallbackReason = err.message;
    }
  }

  const updated = updateComplaint(stored.ticket_id, (curr) => ({
    ...curr,
    status: stageDecision.stage >= 3 ? 'Escalated' : 'In Progress',
    escalated_at: escalatedAt,
    escalation_stage: stageDecision.stage,
    escalation_stage_name: stageDecision.meta.name,
    escalation_reason: stageDecision.reason,
    recipient: notice.recipient,
    subject: notice.subject,
    english_letter: notice.letter,
    rti_application: notice.rti_application,
    public_alert: notice.public_alert,
    escalation_history: [
      ...(Array.isArray(curr.escalation_history) ? curr.escalation_history : []),
      {
        stage: stageDecision.stage,
        at: escalatedAt,
        reason: stageDecision.reason,
        recipient_name: notice.recipient.name,
        recipient_email: notice.recipient.email
      }
    ]
  }));

  const outboxEntries = [];
  outboxEntries.push(
    await dispatchNotice({
      ticket_id: stored.ticket_id,
      department_id: dept.id,
      asset_id: asset?.asset_id || null,
      ward: stored.ward,
      stage: stageDecision.stage,
      type: 'escalation',
      recipient_name: notice.recipient.name,
      recipient_role: notice.recipient.role,
      recipient_email: notice.recipient.email,
      subject: notice.subject,
      body: notice.letter
    })
  );

  if (stageDecision.stage === 4 && notice.rti_application) {
    outboxEntries.push(
      await dispatchNotice({
        ticket_id: stored.ticket_id,
        department_id: dept.id,
        asset_id: asset?.asset_id || null,
        ward: stored.ward,
        stage: 4,
        type: 'rti_application',
        recipient_name: `PIO, ${dept.short_name}`,
        recipient_role: 'Public Information Officer',
        recipient_email: asset?.supervising_officer?.email || 'pio@municipality.gov.in',
        subject: `RTI Act 2005 Application — ${stored.ticket_id}`,
        body: notice.rti_application
      })
    );
  }

  if (stageDecision.stage === 4 && notice.public_alert) {
    outboxEntries.push(
      await dispatchNotice({
        ticket_id: stored.ticket_id,
        department_id: dept.id,
        asset_id: asset?.asset_id || null,
        ward: stored.ward,
        stage: 4,
        type: 'public_alert',
        recipient_name: 'Public / Local Media Feed',
        recipient_role: 'Public Accountability Broadcast',
        recipient_email: '',
        subject: `Public Alert — ${stored.ticket_id}`,
        body: notice.public_alert
      })
    );
  }

  const ttsResult = skip_tts
    ? { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true }
    : await callSarvamTTS(notice.voice_confirmation, langCode, routingRules.supported_languages);

  return {
    ticket_id: stored.ticket_id,
    status: updated.status,
    escalated_at: escalatedAt,
    previous_stage: stored.escalation_stage || 1,
    escalation_stage: stageDecision.stage,
    escalation_stage_name: stageDecision.meta.name,
    escalation_reason: stageDecision.reason,
    recipient: notice.recipient,
    escalation_target: notice.recipient.name,
    traffic_count: updated.traffic_count,
    priority_level: updated.priority_level,
    escalation_subject: notice.subject,
    escalation_letter: notice.letter,
    rti_application: notice.rti_application,
    public_alert: notice.public_alert,
    regional_escalation_summary: notice.regional_summary,
    voice_confirmation: notice.voice_confirmation,
    outbox_entries: outboxEntries.map((e) => ({
      outbox_id: e.outbox_id,
      type: e.type,
      recipient_email: e.recipient_email,
      dispatch_mode: e.dispatch_mode
    })),
    audio_base64: ttsResult.audio_base64,
    audio_mime: ttsResult.audio_mime || 'audio/wav',
    tts_fallback: ttsResult.tts_fallback,
    pipeline_meta: {
      llm_used: llmUsed,
      llm_usage: llmUsage,
      llm_fallback_reason: llmFallbackReason,
      compact_context_chars: JSON.stringify(compactPayload).length
    }
  };
}

/**
 * POST /api/chat
 * Lightweight deterministic 2-3 step session chatbot triggering the full SankatSaathi pipeline.
 */
app.post(
  '/api/chat',
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'photo', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const audioFile = req.files?.audio?.[0] || null;
      const photoFile = req.files?.photo?.[0] || null;
      const sessionId = (req.body.session_id || '').trim() || null;
      const authUser = getUserFromRequest(req);
      const message = (req.body.message || req.body.text || '').trim();
      const location = (req.body.location || '').trim() || authUser?.address || '';
      const rawLang = String(req.body.language_code || 'auto').trim();
      const languageCode = rawLang === 'auto' ? 'auto' : normalizeLanguageCode(rawLang, 'auto');
      const confirm = parseBooleanFlag(req.body.confirm);
      const useLlmReply =
        req.body.use_llm_reply !== undefined ? parseBooleanFlag(req.body.use_llm_reply) : true;
      const skipTts = parseBooleanFlag(req.body.skip_tts);
      const forceLlm = parseBooleanFlag(req.body.force_llm);
      const geoInput =
        parseGeoInput(req.body.geo) ||
        (req.body.lat && req.body.lng ? { lat: Number(req.body.lat), lng: Number(req.body.lng) } : null);

      let sttTranscript = '';
      let sttDetectedLang = null;
      if (audioFile) {
        if (!isApiKeyConfigured()) {
          return res.status(503).json({
            error: 'SARVAM_API_KEY is not configured. Voice STT requires a live key in .env.'
          });
        }
        const sttResult = await callSarvamSTT(audioFile, location);
        sttTranscript = sttResult.transcript;
        sttDetectedLang = sttResult.detected_language_code;
      }

      const result = await handleChatTurn({
        sessionId,
        message,
        location,
        geo: geoInput,
        languageCode,
        sttDetectedLang,
        audioFile,
        photoFile,
        sttTranscript,
        confirm,
        useLlmReply,
        routingRules,
        runReportPipeline: (params) => processComplaintReport({ ...params, skipTts, forceLlm }),
        runEscalatePipeline: (params) => processEscalation({ ...params, skip_tts: skipTts, force_llm: forceLlm })
      });

      return res.json(result);
    } catch (err) {
      console.error('[POST /api/chat Error]', err);
      return res.status(err.statusCode || 500).json({ error: err.message || 'Chat processing error.' });
    }
  }
);

/**
 * POST /api/report
 * Pipeline: STT/Vision -> zero-token classify/asset/cluster/score -> conditional compact LLM -> outbox + TTS
 */
app.post(
  '/api/report',
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'photo', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      const audioFile = req.files?.audio?.[0] || null;
      const photoFile = req.files?.photo?.[0] || null;
      const authUser = getUserFromRequest(req);
      const rawText = (req.body.text || '').trim();
      const location = (req.body.location || '').trim() || authUser?.address || 'Location not specified';
      const explicitAssetId = (req.body.asset_id || '').trim() || null;
      const languageCode = normalizeLanguageCode(req.body.language_code);
      const forceLlm = parseBooleanFlag(req.body.force_llm);
      const skipTts = parseBooleanFlag(req.body.skip_tts);
      const geoInput =
        parseGeoInput(req.body.geo) ||
        (req.body.lat && req.body.lng ? { lat: Number(req.body.lat), lng: Number(req.body.lng) } : null) ||
        parseGeoInput(location);

      if (!audioFile && !rawText) {
        return res.status(400).json({
          error: 'Please provide either a voice recording or a text description of the civic issue.'
        });
      }

      const result = await processComplaintReport({
        audioFile,
        photoFile,
        rawText,
        location,
        explicitAssetId,
        wardInput: (req.body.ward || '').trim(),
        languageCode,
        geoInput,
        forceLlm,
        skipTts
      });

      return res.json(result);
    } catch (err) {
      console.error('[POST /api/report Error]', err);
      return res.status(err.statusCode || 500).json({
        error: err.message || 'Internal error processing complaint report.'
      });
    }
  }
);

/**
 * POST /api/escalate
 * Advance an existing ticket along the 4-stage "Human Sharpness" escalation ladder (1 -> 4).
 */
app.post('/api/escalate', async (req, res) => {
  try {
    const { ticket_id, target_stage, language_code, force_llm, skip_tts } = req.body || {};

    if (!ticket_id) {
      return res.status(400).json({ error: 'ticket_id is required to escalate a complaint.' });
    }

    const result = await processEscalation({
      ticket_id,
      target_stage,
      language_code,
      force_llm: parseBooleanFlag(force_llm),
      skip_tts: parseBooleanFlag(skip_tts)
    });

    return res.json(result);
  } catch (err) {
    console.error('[POST /api/escalate Error]', err);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Internal error drafting escalation notice.'
    });
  }
});

// Fallback to frontend SPA entry
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  const cfg = getSarvamConfig();
  console.log(`\nSankatSaathi running at http://localhost:${PORT}`);
  console.log(`Sarvam API Key: ${isApiKeyConfigured() ? 'Configured' : 'Not set (deterministic fallback active)'}`);
  console.log(`SMTP Dispatch: ${isSmtpConfigured() ? 'Configured' : 'Simulated Outbox (data/outbox.json)'}`);
  console.log(`Models -> STT: ${cfg.sttModel} | Vision: ${cfg.visionModel} | LLM: ${cfg.llmModel} | TTS: ${cfg.ttsModel}\n`);
});
