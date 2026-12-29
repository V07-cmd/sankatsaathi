'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { geocodePlace, fetchNearbyAuthorityOffices, fetchRealNicDirectory } = require('./lib/geo_lookup');
const { bootstrapAdminIfConfigured } = require('./lib/auth');
const { createRateLimiter } = require('./lib/rate_limit');
const {
  securityShieldMiddleware,
  detectPromptInjection,
  recordSecurityEvent
} = require('./lib/security_shield');
const { startEscalationScheduler } = require('./lib/scheduler');
const { isSupabaseConfigured } = require('./lib/db');
const { createTeammateBRouter } = require('./routes/teammate_b');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// ---------------------------------------------------------------------------
// Configuration & Routing Matrix (Verified live Sarvam AI models)
// ---------------------------------------------------------------------------
const SARVAM_BASE_URL = (process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai').replace(/\/$/, '');
const SARVAM_API_KEY = (process.env.SARVAM_API_KEY || '').trim();
const SARVAM_STT_MODEL = process.env.SARVAM_STT_MODEL || 'saaras:v3';
const SARVAM_LLM_MODEL = process.env.SARVAM_LLM_MODEL || 'sarvam-105b-conversations';
const SARVAM_TTS_MODEL = process.env.SARVAM_TTS_MODEL || 'bulbul:v3';
const SARVAM_TTS_SPEAKER = process.env.SARVAM_TTS_SPEAKER || 'shubh';
// Default Sarvam custom voice resource ID (not an API secret; API calls still require SARVAM_API_KEY)
const DEFAULT_APARICHIT_VOICE_ID = 'svc-e7d0f1f2-0bea-4992-932a-2239ee3d55c9';
const SARVAM_APARICHIT_VOICE_ID = (process.env.SARVAM_APARICHIT_VOICE_ID || process.env.SARVAM_CUSTOM_VOICE_ID || DEFAULT_APARICHIT_VOICE_ID).trim();

const ALLOWED_BULBUL_SPEAKERS = new Set([
  'shubh', 'ritu', 'priya', 'neha', 'rahul', 'pooja', 'rohan', 'simran',
  'kavya', 'amit', 'dev', 'ishita', 'shreya', 'ratan', 'varun', 'manan',
  'sumit', 'roopa', 'kabir', 'aayan', 'ashutosh', 'advait', 'anushka',
  'abhilash', 'manisha', 'vidya', 'arya', 'karun', 'hitesh', 'aditya'
]);

const ROUTING_RULES_PATH = path.join(__dirname, 'routing_rules.json');
const routingRules = JSON.parse(fs.readFileSync(ROUTING_RULES_PATH, 'utf8'));
const departmentById = new Map(routingRules.departments.map((d) => [d.id, d]));
const languageByCode = new Map(routingRules.supported_languages.map((l) => [l.code, l]));

// Two-tier LRU + disk-persistent cache for Bulbul TTS audio
const TTS_CACHE_DIR = path.join(__dirname, '.tts-cache');
const TTS_CACHE_MAX = Number(process.env.TTS_CACHE_MAX) || 200;
const TTS_DISK_CACHE_MAX = Number(process.env.TTS_DISK_CACHE_MAX) || 500;
const TTS_CACHE_TTL_MS = (Number(process.env.TTS_CACHE_TTL_HOURS) || 24 * 7) * 3600 * 1000;
const ttsCache = new Map(); // L1 memory LRU
const ttsInFlight = new Map(); // Deduplicate concurrent requests
const ttsCacheStats = { hits_memory: 0, hits_disk: 0, misses: 0, deduped: 0 };

try {
  fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
} catch (err) {
  console.warn(`[TTS Cache] Could not create cache directory: ${err.message}`);
}

// ---------------------------------------------------------------------------
// Middleware (Security: serve ONLY public/, never the repo root!)
// ---------------------------------------------------------------------------
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Cross-Origin-Resource-Policy', 'same-site');
  res.set('X-DNS-Prefetch-Control', 'off');
  res.set('Permissions-Policy', 'geolocation=(self), microphone=(self), camera=(self)');
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; media-src 'self' data: blob:; connect-src 'self' https://api.sarvam.ai https://*.supabase.co; frame-ancestors 'none'; base-uri 'self'; object-src 'none'"
  );
  if (process.env.NODE_ENV === 'production') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
const allowedOrigins = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean)
);
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true); // same-origin / curl / server-to-server
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return cb(null, true);
    if (allowedOrigins.has(origin.replace(/\/$/, ''))) return cb(null, true);
    return cb(null, false);
  },
  credentials: true
}));
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));
// Anti-hack & WAF request shield (path traversal, scanner honeypot, XSS/SQLi, prototype pollution, temp IP bans)
app.use(securityShieldMiddleware);
app.use('/api', createRateLimiter({ windowMs: 60 * 1000, max: 180, name: 'api' }));
// Tiered AI-credit protection rate limiters
const aiEndpointLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 25, name: 'ai' });
const ttsEndpointLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 45, name: 'tts' });
const prefetchEndpointLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 6, name: 'tts-prefetch' });
app.use(['/api/report', '/api/escalate', '/api/chat', '/api/call/turn', '/api/aparichit/awaken'], aiEndpointLimiter);
app.use('/api/tts/prefetch', prefetchEndpointLimiter);
app.use('/api/tts', ttsEndpointLimiter);
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function hasApiKey() {
  return Boolean(SARVAM_API_KEY && SARVAM_API_KEY !== 'your_sarvam_api_subscription_key_here');
}

function ensureApiKey() {
  if (!hasApiKey()) {
    const err = new Error('SARVAM_API_KEY is not configured. Add it to your .env file to use Live API mode.');
    err.statusCode = 503;
    throw err;
  }
}

function generateTicketId() {
  const year = new Date().getFullYear();
  const suffix = crypto.randomInt(1000, 9999);
  return `SS-${year}-${suffix}`;
}

function getLanguageMeta(code) {
  return languageByCode.get(code) || languageByCode.get('hi-IN') || routingRules.supported_languages[0];
}

function normalizeLanguageCode(code) {
  return getLanguageMeta(code).code;
}

function normalizeSpeaker(speaker) {
  const s = String(speaker || '').trim().toLowerCase();
  return ALLOWED_BULBUL_SPEAKERS.has(s) ? s : SARVAM_TTS_SPEAKER;
}

function extractJsonObject(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('LLM returned an empty response.');
  }
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('Could not parse strict JSON from Sarvam LLM response.');
  }
}

function classifyByKeywords(text) {
  const normalized = (text || '').toLowerCase();
  let bestDept = departmentById.get(routingRules.default_department_id) || routingRules.departments[0];
  let bestScore = -1;

  for (const dept of routingRules.departments) {
    let score = 0;
    for (const kw of dept.keywords) {
      if (normalized.includes(kw.toLowerCase())) {
        score += kw.includes(' ') ? 3 : 2;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestDept = dept;
    }
  }

  return {
    department: bestDept,
    confidence: bestScore > 0 ? Math.min(0.95, 0.55 + bestScore * 0.08) : 0.45
  };
}

function normalizeUrgency(value, department, text) {
  const v = String(value || '').toLowerCase();
  if (v === 'high' || v === 'medium' || v === 'low') {
    return v.charAt(0).toUpperCase() + v.slice(1);
  }
  const lower = (text || '').toLowerCase();
  if ((department.high_urgency_keywords || []).some((kw) => lower.includes(kw.toLowerCase()))) {
    return 'High';
  }
  return department.sla_hours <= 24 ? 'High' : 'Medium';
}

function buildCompactRoutingContext() {
  return routingRules.departments.map((d) => ({
    id: d.id,
    authority_name: d.name,
    scope: d.scope,
    sla_hours: d.sla_hours,
    escalation_target: d.escalation_target,
    sample_keywords: d.keywords.slice(0, 18)
  }));
}

async function parseErrorBody(response) {
  const text = await response.text().catch(() => '');
  try {
    const json = JSON.parse(text);
    return json.error?.message || json.detail || json.message || text;
  } catch {
    return text || `HTTP ${response.status}`;
  }
}

function makeTtsCacheKey(ttsLang, speaker, trimmedText) {
  // Normalize whitespace & repeated punctuation so nearly-identical spoken lines still hit cache
  const normalized = String(trimmedText || '').toLowerCase().replace(/\s+/g, ' ').replace(/[!?.]{2,}/g, '.').trim();
  const raw = `${SARVAM_TTS_MODEL}|${ttsLang}|${speaker}|${normalized}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function getTtsDiskPath(cacheKey) {
  return path.join(TTS_CACHE_DIR, `${cacheKey}.json`);
}

function readTtsMemoryCache(cacheKey) {
  if (!ttsCache.has(cacheKey)) return null;
  const entry = ttsCache.get(cacheKey);
  if (Date.now() - (entry._cachedAt || 0) > TTS_CACHE_TTL_MS) {
    ttsCache.delete(cacheKey);
    return null;
  }
  // Promote to most-recently-used position
  ttsCache.delete(cacheKey);
  ttsCache.set(cacheKey, entry);
  return entry;
}

function readTtsDiskCache(cacheKey) {
  const filePath = getTtsDiskPath(cacheKey);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed?.audio_base64 || Date.now() - (parsed._cachedAt || 0) > TTS_CACHE_TTL_MS) {
      fs.unlink(filePath, () => {});
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function fetchWithTimeout(url, options, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error(`Sarvam API request timed out after ${Math.round(timeoutMs / 1000)}s.`);
      timeoutErr.statusCode = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function writeTtsCache(cacheKey, value) {
  const entry = { ...value, _cachedAt: Date.now() };
  if (ttsCache.has(cacheKey)) {
    ttsCache.delete(cacheKey);
  } else if (ttsCache.size >= TTS_CACHE_MAX) {
    const oldestKey = ttsCache.keys().next().value;
    ttsCache.delete(oldestKey);
  }
  ttsCache.set(cacheKey, entry);

  // Persist to disk atomically (write temp file then rename) without blocking the response
  const filePath = getTtsDiskPath(cacheKey);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.promises.writeFile(tmpPath, JSON.stringify(entry), 'utf8')
    .then(() => fs.promises.rename(tmpPath, filePath))
    .then(() => pruneTtsDiskCache())
    .catch(() => fs.promises.unlink(tmpPath).catch(() => {}));
}

let diskPruneRunning = false;
async function pruneTtsDiskCache() {
  if (diskPruneRunning) return;
  diskPruneRunning = true;
  try {
    const files = await fs.promises.readdir(TTS_CACHE_DIR);
    const jsonFiles = files.filter((f) => f.endsWith('.json'));
    if (jsonFiles.length <= TTS_DISK_CACHE_MAX) return;
    const stats = await Promise.all(
      jsonFiles.map(async (name) => {
        const full = path.join(TTS_CACHE_DIR, name);
        const st = await fs.promises.stat(full).catch(() => null);
        return st ? { full, mtimeMs: st.mtimeMs } : null;
      })
    );
    const valid = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = valid.slice(0, Math.max(0, valid.length - TTS_DISK_CACHE_MAX));
    await Promise.all(toRemove.map((f) => fs.promises.unlink(f.full).catch(() => {})));
  } catch {
    // Ignore prune errors
  } finally {
    diskPruneRunning = false;
  }
}

function getTtsDiskCount() {
  try {
    return fs.readdirSync(TTS_CACHE_DIR).filter((f) => f.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

function stripCacheMeta(entry) {
  const { _cachedAt, ...publicData } = entry;
  return publicData;
}

// ---------------------------------------------------------------------------
// Sarvam AI API Clients
// ---------------------------------------------------------------------------
function sanitizeMimeAndExt(mimeType, originalName = '') {
  // Sarvam rejects codec suffixes like "audio/webm;codecs=opus" with HTTP 400!
  const baseMime = String(mimeType || 'audio/webm').split(';')[0].trim().toLowerCase() || 'audio/webm';
  const extMap = {
    'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
    'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/flac': 'flac'
  };
  const ext = extMap[baseMime] || 'webm';
  const filename = originalName ? originalName.replace(/\.[a-z0-9]+$/i, `.${ext}`) : `complaint.${ext}`;
  return { baseMime, ext, filename };
}

function cleanTextForSpeech(rawText, maxLen = 900) {
  return String(rawText || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_`#>~|]/g, '')
    .replace(/•/g, ', ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

async function callSarvamSTT(audioFile, locationHint, languageCode) {
  const formData = new FormData();
  const { baseMime, filename } = sanitizeMimeAndExt(audioFile.mimetype, audioFile.originalname);
  formData.append('file', new Blob([audioFile.buffer], { type: baseMime }), filename);
  formData.append('model', SARVAM_STT_MODEL);

  // saaras:v3 / saaras:v4 use /speech-to-text with mode=translate; legacy v1/v2.5 use /speech-to-text-translate
  const isLegacyTranslate = SARVAM_STT_MODEL === 'saaras:v1' || SARVAM_STT_MODEL === 'saaras:v2.5';
  const endpoint = isLegacyTranslate ? '/speech-to-text-translate' : '/speech-to-text';

  if (!isLegacyTranslate) {
    formData.append('mode', 'translate');
    if (languageCode) {
      formData.append('language_code', languageCode);
    }
  } else if (locationHint) {
    formData.append('prompt', `Indian civic complaint near ${locationHint}.`);
  }

  const response = await fetchWithTimeout(`${SARVAM_BASE_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'api-subscription-key': SARVAM_API_KEY },
    body: formData
  }, 25000);

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    const err = new Error(`Sarvam STT failed (${response.status}): ${detail}`);
    err.statusCode = 502;
    throw err;
  }

  const data = await response.json();
  return {
    transcript: (data.transcript || '').trim(),
    detected_language_code: data.language_code || languageCode || null
  };
}

async function callSarvamLLM(messages, temperature = 0.2, maxTokens = 1600) {
  const response = await fetchWithTimeout(`${SARVAM_BASE_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'api-subscription-key': SARVAM_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: SARVAM_LLM_MODEL,
      messages,
      temperature,
      max_tokens: maxTokens
    })
  }, 30000);

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    const err = new Error(`Sarvam LLM failed (${response.status}): ${detail}`);
    err.statusCode = 502;
    throw err;
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  try {
    return extractJsonObject(content);
  } catch (parseErr) {
    parseErr.statusCode = 502;
    throw parseErr;
  }
}

async function callSarvamVoiceClone(text, targetLang, voiceId) {
  const cleanText = cleanTextForSpeech(text, 940);
  if (!cleanText || !voiceId || !hasApiKey()) return null;
  try {
    const formData = new FormData();
    formData.append('voice_id', voiceId);
    formData.append('text', cleanText);
    formData.append('language_code', targetLang);
    const response = await fetchWithTimeout(`${SARVAM_BASE_URL}/voices/clone`, {
      method: 'POST',
      headers: { 'api-subscription-key': SARVAM_API_KEY },
      body: formData
    }, 18000);
    if (!response.ok) return null;
    const data = await response.json();
    const payload = data.data || data;
    const audioBase64 = payload.audio_b64 || (Array.isArray(payload.audios) ? payload.audios[0] : null) || payload.audio || payload.audio_base64 || null;
    if (!audioBase64) return null;
    return {
      audio_base64: audioBase64,
      audio_mime: 'audio/wav',
      language_code_used: targetLang,
      language_fallback_used: false,
      speaker: 'aparichit_clone',
      voice_source: 'cloned_aparichit',
      model: 'instant-voice-clone',
      tts_fallback: false,
      cached: false,
      cache_source: 'miss'
    };
  } catch (err) {
    console.warn(`[Sarvam Voice Clone Warning] ${err.message}`);
    return null;
  }
}

async function callSarvamTTS(text, requestedLangCode, requestedSpeaker, options = {}) {
  if (!text) return { audio_base64: null, tts_fallback: true, cache_source: 'none' };

  const level = Math.max(0, Math.min(3, Number(options.aparichitLevel) || 0));
  const langMeta = getLanguageMeta(requestedLangCode);
  // If language doesn't have GA Bulbul voice, use configured fallback language (e.g., hi-IN / bn-IN / mr-IN)
  const ttsLang = langMeta.bulbul_tts ? langMeta.code : (langMeta.tts_fallback_lang || 'hi-IN');
  // Progressively deepen speaker voice as Aparichit level rises (0 -> 1 -> 2 -> 3)
  const progressiveSpeaker =
    level >= 2 ? 'aditya' :
    level === 1 ? 'ratan' :
    normalizeSpeaker(requestedSpeaker || langMeta.tts_speaker);
  const trimmedText = cleanTextForSpeech(text, 1200);
  if (!trimmedText) return { audio_base64: null, tts_fallback: true, cache_source: 'none' };
  const useClone = level >= 3 && Boolean(SARVAM_APARICHIT_VOICE_ID);
  const cacheKey = makeTtsCacheKey(ttsLang, useClone ? `clone:${SARVAM_APARICHIT_VOICE_ID}` : `${progressiveSpeaker}:L${level}`, trimmedText);

  // L1: Memory LRU cache hit
  const memHit = readTtsMemoryCache(cacheKey);
  if (memHit) {
    ttsCacheStats.hits_memory += 1;
    return { ...stripCacheMeta(memHit), cached: true, cache_source: 'memory', cache_key: cacheKey };
  }

  // L2: Disk-persistent cache hit (survives restarts)
  const diskHit = readTtsDiskCache(cacheKey);
  if (diskHit) {
    ttsCacheStats.hits_disk += 1;
    ttsCache.set(cacheKey, diskHit);
    return { ...stripCacheMeta(diskHit), cached: true, cache_source: 'disk', cache_key: cacheKey };
  }

  // Deduplicate concurrent identical requests
  if (ttsInFlight.has(cacheKey)) {
    ttsCacheStats.deduped += 1;
    const shared = await ttsInFlight.get(cacheKey);
    return { ...shared, cached: true, cache_source: 'deduped', cache_key: cacheKey };
  }

  ttsCacheStats.misses += 1;

  const isBulbulV3Plus = SARVAM_TTS_MODEL === 'bulbul:v3' || SARVAM_TTS_MODEL === 'bulbul:v4-flash';
  const payload = isBulbulV3Plus
    ? {
        text: trimmedText,
        target_language_code: ttsLang,
        speaker: progressiveSpeaker,
        model: SARVAM_TTS_MODEL,
        ...(level > 0 ? { pace: [1.0, 0.96, 0.91, 0.86][level], temperature: [0.6, 0.55, 0.5, 0.45][level] } : {})
      }
    : {
        inputs: [trimmedText.slice(0, 480)],
        target_language_code: ttsLang,
        speaker: progressiveSpeaker,
        model: SARVAM_TTS_MODEL,
        enable_preprocessing: true
      };

  const fetchPromise = (async () => {
    try {
      // Level 3: prefer real Sarvam Instant Voice Clone when SARVAM_APARICHIT_VOICE_ID is configured
      if (useClone) {
        const cloned = await callSarvamVoiceClone(trimmedText, ttsLang, SARVAM_APARICHIT_VOICE_ID);
        if (cloned?.audio_base64) {
          cloned.cache_key = cacheKey;
          writeTtsCache(cacheKey, cloned);
          return cloned;
        }
      }

      const response = await fetchWithTimeout(`${SARVAM_BASE_URL}/text-to-speech`, {
        method: 'POST',
        headers: {
          'api-subscription-key': SARVAM_API_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      }, 15000);

      if (!response.ok) {
        const detail = await parseErrorBody(response);
        console.warn(`[Sarvam TTS Warning] ${ttsLang}/${progressiveSpeaker} ${response.status}: ${detail}`);
        return { audio_base64: null, tts_fallback: true, tts_error: detail, language_code_used: ttsLang, cache_source: 'miss' };
      }

      const data = await response.json();
      const audioBase64 = Array.isArray(data.audios) ? data.audios[0] : data.audio || null;
      const result = {
        audio_base64: audioBase64,
        audio_mime: 'audio/wav',
        language_code_used: ttsLang,
        language_fallback_used: ttsLang !== langMeta.code,
        speaker: progressiveSpeaker,
        voice_source: level >= 2 ? 'bulbul_aparichit_fallback' : 'bulbul',
        model: SARVAM_TTS_MODEL,
        aparichit_level: level,
        tts_fallback: !audioBase64,
        cached: false,
        cache_source: 'miss',
        cache_key: cacheKey
      };

      if (audioBase64) {
        writeTtsCache(cacheKey, result);
      }
      return result;
    } catch (err) {
      console.warn(`[Sarvam TTS Warning] ${err.message}`);
      return { audio_base64: null, tts_fallback: true, tts_error: err.message, language_code_used: ttsLang, cache_source: 'miss' };
    } finally {
      ttsInFlight.delete(cacheKey);
    }
  })();

  ttsInFlight.set(cacheKey, fetchPromise);
  return fetchPromise;
}

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  const bulbulCount = routingRules.supported_languages.filter((l) => l.bulbul_tts).length;
  res.json({
    ok: true,
    service: 'SankatSaathi API',
    sarvam_key_configured: hasApiKey(),
    supabase_configured: isSupabaseConfigured(),
    models: {
      stt: SARVAM_STT_MODEL,
      llm: SARVAM_LLM_MODEL,
      tts: SARVAM_TTS_MODEL,
      tts_speaker: SARVAM_TTS_SPEAKER
    },
    supported_languages_count: routingRules.supported_languages.length,
    bulbul_tts_languages_count: bulbulCount,
    departments: routingRules.departments.length,
    tts_cache: {
      memory_entries: ttsCache.size,
      disk_entries: getTtsDiskCount(),
      ...ttsCacheStats
    }
  });
});

app.get('/api/rules', (req, res) => {
  res.json(routingRules);
});

function trimSentence(text, maxLen = 220) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastPeriod = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('? '));
  if (lastPeriod > 60) return slice.slice(0, lastPeriod + 1);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > 60 ? slice.slice(0, lastSpace) : slice) + '…';
}

// Zero-LLM grounded live search for nearby civic authorities & quick facts (no hallucinations, source-linked)
app.get('/api/authorities/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 160);
  const location = String(req.query.location || '').trim().slice(0, 120);
  if (!q) {
    return res.status(400).json({ error: 'Query parameter "q" is required.' });
  }

  const startedAt = Date.now();
  const fullQuery = [q, location].filter(Boolean).join(' ');
  const isPlaceQuery = Boolean(location) || /\b(near|nearby|station|office|board|corporation|municipality|panchayat|police|hospital|fire|court|discom|wbsedcl|cesc|bescom|pwd|nhai|kolkata|delhi|mumbai|noida|bengaluru|bangalore|chennai|hyderabad|pune|ward|sector|road|lane)\b/i.test(fullQuery);
  const results = [];
  const errors = [];

  const uaHeaders = { 'User-Agent': 'SankatSaathi/1.0 (civic complaint router)' };
  const tasks = [];

  if (isPlaceQuery) {
    const nominatimUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=4&addressdetails=1&countrycodes=in&q=${encodeURIComponent(fullQuery)}`;
    tasks.push(
      fetchWithTimeout(nominatimUrl, { headers: uaHeaders }, 8000)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`OSM HTTP ${r.status}`))))
        .then((data) => ({ kind: 'osm', data }))
    );

    // Real Overpass physical offices + Official Govt of India NIC Who's Who directory (from Drive project!)
    const placeGuess = fullQuery.replace(/\b(municipal|corporation|electricity|police|office|board|pwd|nhai|station|near|nearby|helpline)\b/gi, '').replace(/\s+/g, ' ').trim() || fullQuery;
    tasks.push(
      (async () => {
        const geo = await geocodePlace(placeGuess);
        if (!geo) return { kind: 'geo_intel', offices: [], officers: [], portal_url: null };
        const [offices, nic] = await Promise.all([
          fetchNearbyAuthorityOffices(geo.lat, geo.lng, 8000),
          fetchRealNicDirectory(geo.district || geo.city || placeGuess)
        ]);
        return { kind: 'geo_intel', offices, officers: nic.officers, portal_url: nic.portal_url };
      })()
    );
  }

  const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(fullQuery)}&format=json&no_html=1&skip_disambig=1`;
  tasks.push(
    fetchWithTimeout(ddgUrl, { headers: uaHeaders }, 8000)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`DDG HTTP ${r.status}`))))
      .then((data) => ({ kind: 'ddg', data }))
  );

  // Wikipedia search + concise summary for general / concept queries
  const wikiSearchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=3&utf8=1&format=json&srsearch=${encodeURIComponent(fullQuery)}`;
  tasks.push(
    fetchWithTimeout(wikiSearchUrl, { headers: uaHeaders }, 8000)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Wiki HTTP ${r.status}`))))
      .then((data) => ({ kind: 'wiki', data }))
  );

  const settled = await Promise.allSettled(tasks);
  for (const s of settled) {
    if (s.status === 'rejected') {
      errors.push(s.reason?.message || 'Lookup failed');
      continue;
    }
    const { kind, data } = s.value;

    if (kind === 'osm' && Array.isArray(data)) {
      for (const item of data.slice(0, 4)) {
        if (!item?.display_name) continue;
        results.push({
          source: 'OpenStreetMap',
          title: (item.name || item.display_name.split(',')[0]).trim(),
          snippet: item.display_name,
          lat: item.lat,
          lon: item.lon,
          url: `https://www.openstreetmap.org/?mlat=${encodeURIComponent(item.lat)}&mlon=${encodeURIComponent(item.lon)}#map=16/${encodeURIComponent(item.lat)}/${encodeURIComponent(item.lon)}`
        });
      }
    }

    if (kind === 'geo_intel') {
      for (const o of (s.value.officers || []).slice(0, 4)) {
        results.push({
          source: 'Govt NIC Directory',
          title: `${o.name} — ${o.role}`,
          snippet: [o.email ? `Email: ${o.email}` : '', o.phone ? `Phone: ${o.phone}` : ''].filter(Boolean).join(' | ') || 'Official district directory entry',
          url: o.source_url
        });
      }
      for (const off of (s.value.offices || []).slice(0, 4)) {
        results.push({
          source: 'Overpass Office',
          title: `${off.name} (${off.distance_km} km)`,
          snippet: [off.category, off.address, off.phone ? `Ph: ${off.phone}` : ''].filter(Boolean).join(' · '),
          url: off.url
        });
      }
    }

    if (kind === 'ddg' && data) {
      if (data.AbstractText) {
        results.push({
          source: 'DuckDuckGo',
          title: data.Heading || q,
          snippet: trimSentence(data.AbstractText, 220),
          url: data.AbstractURL || `https://duckduckgo.com/?q=${encodeURIComponent(fullQuery)}`
        });
      }
      if (Array.isArray(data.RelatedTopics)) {
        for (const topic of data.RelatedTopics) {
          if (results.length >= 6) break;
          // Skip useless DuckDuckGo /c/ category links
          if (!topic?.Text || !topic?.FirstURL || topic.FirstURL.includes('/c/')) continue;
          results.push({
            source: 'DuckDuckGo',
            title: String(topic.Text).split(' - ')[0].slice(0, 80),
            snippet: trimSentence(topic.Text, 180),
            url: topic.FirstURL
          });
        }
      }
    }

    if (kind === 'wiki' && Array.isArray(data?.query?.search)) {
      for (const hit of data.query.search.slice(0, 3)) {
        const plain = String(hit.snippet || '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim();
        if (!hit?.title || !plain) continue;
        results.push({
          source: 'Wikipedia',
          title: hit.title,
          snippet: trimSentence(plain, 200),
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`
        });
      }
    }
  }

  // Deduplicate by title (case-insensitive) and prefer OpenStreetMap for place queries, Wikipedia for general facts
  const seenTitles = new Set();
  const deduped = [];
  for (const r of results) {
    const key = r.title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    deduped.push(r);
  }
  const placeSourceRank = (src) =>
    src === 'Govt NIC Directory' ? 0 : src === 'Overpass Office' ? 1 : src === 'OpenStreetMap' ? 2 : 3;
  const ranked = isPlaceQuery
    ? deduped.sort((a, b) => placeSourceRank(a.source) - placeSourceRank(b.source))
    : deduped.sort((a, b) => (a.source === 'Wikipedia' ? -1 : b.source === 'Wikipedia' ? 1 : 0));
  const finalResults = ranked.slice(0, 6);

  // Verified static Indian civic helpline match (only for civic queries)
  const matchedDept = classifyByKeywords(fullQuery);
  const verifiedHelpline = matchedDept.confidence > 0.45
    ? {
        source: 'Verified Helpline',
        title: matchedDept.department.short_name,
        snippet: `Helpline: ${matchedDept.department.helpline} | SLA: ${matchedDept.department.sla_hours}h | Portal: ${matchedDept.department.portal_hint}`,
        url: `https://duckduckgo.com/?q=${encodeURIComponent(matchedDept.department.name + ' official portal')}`
      }
    : null;

  const useAi = req.query.ai === '1' || req.query.ai === 'true';
  let aiAnswer = null;
  let aiError = null;
  if (useAi && finalResults.length > 0 && hasApiKey()) {
    try {
      const groundedContext = finalResults.map((r, i) => `[${i + 1}] (${r.source}) ${r.title}: ${r.snippet}`).join('\n');
      const helplineLine = verifiedHelpline ? `\nVerified Helpline: ${verifiedHelpline.title} — ${verifiedHelpline.snippet}` : '';
      const llmJson = await callSarvamLLM([
        {
          role: 'system',
          content: 'You are a grounded civic authority assistant for India. Return STRICT JSON ONLY: {"answer": "1-3 concise sentences", "best_index": 1}. Use ONLY the provided sources. Do NOT invent phone numbers, names, addresses, or URLs. If the sources do not clearly list the right authority, state that directly.'
        },
        {
          role: 'user',
          content: `Query: ${fullQuery}\n\nSources:\n${groundedContext}${helplineLine}`
        }
      ], 0.1, 350);
      if (llmJson?.answer) {
        aiAnswer = {
          text: String(llmJson.answer).trim(),
          best_index: Number(llmJson.best_index) || 1,
          model: SARVAM_LLM_MODEL,
          grounded_only: true
        };
      }
    } catch (err) {
      aiError = err.message || 'AI synthesis unavailable';
    }
  } else if (useAi && !hasApiKey()) {
    aiError = 'SARVAM_API_KEY not configured (showing zero-LLM grounded results).';
  }

  return res.json({
    ok: true,
    zero_llm: !aiAnswer,
    grounded: finalResults.length > 0,
    query: fullQuery,
    query_type: isPlaceQuery ? 'place' : 'general',
    latency_ms: Date.now() - startedAt,
    count: finalResults.length,
    summary: aiAnswer
      ? aiAnswer.text
      : finalResults.length
        ? `${finalResults[0].title} (${finalResults[0].source})`
        : 'No verified live match found (refusing to guess).',
    ai_answer: aiAnswer,
    ai_error: aiError || undefined,
    results: finalResults,
    verified_helpline: verifiedHelpline,
    errors: errors.length ? errors : undefined
  });
});

app.get('/api/tts/cache-stats', (req, res) => {
  res.json({
    model: SARVAM_TTS_MODEL,
    memory_entries: ttsCache.size,
    memory_max: TTS_CACHE_MAX,
    disk_entries: getTtsDiskCount(),
    disk_max: TTS_DISK_CACHE_MAX,
    ttl_hours: Math.round(TTS_CACHE_TTL_MS / 3600000),
    in_flight: ttsInFlight.size,
    ...ttsCacheStats
  });
});

app.delete('/api/tts/cache', async (req, res) => {
  ttsCache.clear();
  ttsCacheStats.hits_memory = 0;
  ttsCacheStats.hits_disk = 0;
  ttsCacheStats.misses = 0;
  ttsCacheStats.deduped = 0;
  let removed = 0;
  try {
    const files = await fs.promises.readdir(TTS_CACHE_DIR);
    await Promise.all(
      files.filter((f) => f.endsWith('.json')).map(async (f) => {
        await fs.promises.unlink(path.join(TTS_CACHE_DIR, f)).catch(() => {});
        removed += 1;
      })
    );
  } catch {}
  res.json({ ok: true, cleared_disk_entries: removed });
});

app.post('/api/tts/prefetch', async (req, res) => {
  try {
    ensureApiKey();
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 10) : [];
    if (!items.length) {
      return res.json({ ok: true, prefetched: 0, results: [] });
    }
    const results = await Promise.all(
      items.map(async (item) => {
        if (!item?.text || !String(item.text).trim()) return { ok: false, skipped: true };
        const r = await callSarvamTTS(item.text, item.language_code || 'hi-IN', item.speaker);
        return { ok: Boolean(r.audio_base64), cached: Boolean(r.cached), cache_source: r.cache_source };
      })
    );
    return res.json({
      ok: true,
      prefetched: results.filter((r) => r.ok).length,
      results
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ error: err.message || 'Prefetch failed.' });
  }
});

// Dedicated Bulbul TTS endpoint (powers the Motion-Graphical Voice Tutorial & replays)
app.post('/api/tts', async (req, res) => {
  try {
    ensureApiKey();
    const { text, language_code, speaker } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: 'text is required for TTS synthesis.' });
    }
    const ttsResult = await callSarvamTTS(text, language_code || 'hi-IN', speaker);
    if (!ttsResult.audio_base64) {
      return res.status(502).json({
        error: ttsResult.tts_error || 'Bulbul TTS did not return audio.',
        tts_fallback: true
      });
    }
    res.set('X-TTS-Cache', String(ttsResult.cache_source || 'miss').toUpperCase());
    res.set('Cache-Control', 'public, max-age=86400');
    return res.json(ttsResult);
  } catch (err) {
    console.error('[POST /api/tts Error]', err);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'TTS error.',
      tts_fallback: true
    });
  }
});

app.post(
  '/api/report',
  upload.fields([
    { name: 'audio', maxCount: 1 },
    { name: 'photo', maxCount: 1 }
  ]),
  async (req, res) => {
    try {
      ensureApiKey();

      const audioFile = req.files?.audio?.[0] || null;
      const photoFile = req.files?.photo?.[0] || null;
      const rawText = (req.body.text || '').trim();
      const location = (req.body.location || '').trim() || 'Location not specified';
      const languageCode = normalizeLanguageCode(req.body.language_code);
      const speaker = normalizeSpeaker(req.body.speaker);
      const langMeta = getLanguageMeta(languageCode);

      if (!audioFile && !rawText) {
        return res.status(400).json({
          error: 'Please provide either a voice recording or a text description of the civic issue.'
        });
      }

      // Step 1: Voice → Text / Translation (Sarvam Saaras STT across 23 languages)
      let sttTranscript = '';
      let detectedLanguage = null;
      if (audioFile) {
        const sttResult = await callSarvamSTT(audioFile, location, languageCode);
        sttTranscript = sttResult.transcript;
        detectedLanguage = sttResult.detected_language_code;
      }

      const combinedComplaint = [rawText, sttTranscript].filter(Boolean).join('\n').trim();
      if (!combinedComplaint) {
        return res.status(422).json({
          error: 'Could not extract any complaint text from the recording. Please try speaking clearly or typing the issue.'
        });
      }

      // Step 2: Classify, route & draft formal complaint (Sarvam LLM)
      const ticketId = generateTicketId();
      const createdAt = new Date().toISOString();
      const readableDate = new Date(createdAt).toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Asia/Kolkata'
      });

      const voiceLangMeta = langMeta.bulbul_tts ? langMeta : getLanguageMeta(langMeta.tts_fallback_lang || 'hi-IN');

      const systemPrompt = [
        'You are SankatSaathi, an expert Indian civic and utility complaint routing agent.',
        'You MUST route every complaint to the single most accurate government department from the provided routing matrix (do NOT default blindly to Municipality).',
        'Return STRICT JSON ONLY — no markdown fences, no commentary, no extra keys.',
        '',
        'Routing matrix:',
        JSON.stringify(buildCompactRoutingContext(), null, 2),
        '',
        'Required JSON schema:',
        '{',
        '  "department_id": "municipal" | "electricity" | "pwd" | "traffic",',
        '  "category": "Short 3-5 word issue category (e.g., Hanging Live Wire Hazard)",',
        '  "urgency": "High" | "Medium" | "Low",',
        '  "urgency_reason": "One concise sentence explaining safety/public impact",',
        '  "issue_summary": "Clean 1-2 sentence English summary of the problem",',
        '  "english_letter": "Complete, submission-ready formal complaint letter addressed to the exact department with Date, Ticket Ref, Subject, Location, factual details, photo-evidence mention if attached, requested action within SLA, and polite sign-off.",',
        `  "regional_summary": "Clear, reassuring 3-4 sentence summary written in ${langMeta.name} (${langMeta.script} script) stating the complaint draft is READY to submit (do NOT claim it was already sent or received by the authority), the target authority, typical SLA hours, and escalation path.",`,
        `  "voice_confirmation": "Exactly 1 warm, natural spoken sentence in ${voiceLangMeta.name} (${voiceLangMeta.script} script) confirming a draft for ticket ${ticketId} is ready for submission to the authority (do NOT say it was already sent or received)."`,
        '}'
      ].join('\n');

      const userPrompt = [
        `Ticket ID: ${ticketId}`,
        `Date (IST): ${readableDate}`,
        `Location: ${location}`,
        `User Preferred Language: ${langMeta.name} (${languageCode})`,
        `Photo Evidence Attached: ${photoFile ? 'Yes (citizen uploaded site photo)' : 'No'}`,
        `Voice Transcript Present: ${sttTranscript ? 'Yes' : 'No'}`,
        '',
        'Citizen Complaint:',
        combinedComplaint
      ].join('\n');

      const llmResult = await callSarvamLLM([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]);

      // Authoritative enrichment from routing_rules.json (never trust LLM for SLAs)
      const fallbackClassification = classifyByKeywords(combinedComplaint);
      const matchedDept = departmentById.get(llmResult.department_id) || fallbackClassification.department;
      const urgency = normalizeUrgency(llmResult.urgency, matchedDept, combinedComplaint);

      const voiceConfirmation =
        (llmResult.voice_confirmation || '').trim() ||
        `Your complaint draft ${ticketId} is ready to submit to ${matchedDept.short_name}. Typical SLA is ${matchedDept.sla_hours} hours.`;

      // Step 3: Spoken confirmation (Sarvam Bulbul v3 TTS)
      const ttsResult = await callSarvamTTS(voiceConfirmation, voiceLangMeta.code, speaker);

      const isElectricalHazard = /\b(spark|sparking|fire|smoke|live wire|hanging wire|snapped wire|bare wire|shock|electrocution|short circuit|transformer|fallen pole)\b/i.test(combinedComplaint)
        || /(चिंगारी|नंगी तार|आग|स्पार्क|খোলা তার|আগুন)/.test(combinedComplaint);
      const isEmergencyHazard = isElectricalHazard
        || /\b(sinkhole|cave-in|bridge crack|collapsed|ambulance|emergency lane|accident)\b/i.test(combinedComplaint);

      return res.json({
        ticket_id: ticketId,
        created_at: createdAt,
        status: 'drafted',
        is_simulated: true,
        language_code: languageCode,
        detected_language_code: detectedLanguage,
        location,
        raw_text: rawText,
        transcript: sttTranscript,
        has_photo: Boolean(photoFile),
        safety_alert: isEmergencyHazard ? {
          level: 'critical',
          is_electrical: isElectricalHazard,
          message: isElectricalHazard
            ? 'Stay away. Call 112 (Emergency) or 1912 (Power Faults) immediately.'
            : 'Stay clear of the hazard. Call 112 (Emergency) immediately.',
          helplines: isElectricalHazard ? ['112', '1912'] : ['112']
        } : null,
        department_id: matchedDept.id,
        routed_authority: {
          id: matchedDept.id,
          name: matchedDept.name,
          short_name: matchedDept.short_name,
          regional_name: matchedDept.regional_names[languageCode] || matchedDept.regional_names[voiceLangMeta.code] || matchedDept.name,
          sla_hours: matchedDept.sla_hours,
          escalation_target: matchedDept.escalation_target,
          regional_escalation_target: matchedDept.regional_escalation_targets[languageCode] || matchedDept.regional_escalation_targets[voiceLangMeta.code] || matchedDept.escalation_target,
          helpline: matchedDept.helpline,
          portal_hint: matchedDept.portal_hint,
          accent: matchedDept.accent
        },
        category: (llmResult.category || 'Civic Infrastructure Issue').trim(),
        urgency,
        urgency_reason: (llmResult.urgency_reason || 'Reported by citizen for timely resolution.').trim(),
        issue_summary: (llmResult.issue_summary || combinedComplaint.slice(0, 180)).trim(),
        english_letter: (llmResult.english_letter || '').trim(),
        regional_summary: (llmResult.regional_summary || voiceConfirmation).trim(),
        voice_confirmation: voiceConfirmation,
        audio_base64: ttsResult.audio_base64,
        audio_mime: ttsResult.audio_mime || 'audio/wav',
        tts_fallback: ttsResult.tts_fallback,
        tts_language_used: ttsResult.language_code_used,
        pipeline_meta: {
          mode: 'live',
          stt_used: Boolean(audioFile),
          stt_model: audioFile ? SARVAM_STT_MODEL : null,
          llm_model: SARVAM_LLM_MODEL,
          tts_model: SARVAM_TTS_MODEL,
          tts_speaker: speaker
        }
      });
    } catch (err) {
      console.error('[POST /api/report Error]', err);
      return res.status(err.statusCode || 500).json({
        error: err.message || 'Internal error processing complaint report.'
      });
    }
  }
);

app.post('/api/escalate', async (req, res) => {
  try {
    ensureApiKey();

    const {
      ticket_id,
      location,
      department_id,
      authority_name,
      escalation_target,
      sla_hours,
      category,
      urgency,
      issue_summary,
      english_letter,
      created_at,
      language_code,
      speaker
    } = req.body || {};

    if (!ticket_id) {
      return res.status(400).json({ error: 'ticket_id is required to draft an escalation notice.' });
    }

    const dept = departmentById.get(department_id) || classifyByKeywords(category || issue_summary || '').department;
    const langCode = normalizeLanguageCode(language_code);
    const langMeta = getLanguageMeta(langCode);
    const voiceLangMeta = langMeta.bulbul_tts ? langMeta : getLanguageMeta(langMeta.tts_fallback_lang || 'hi-IN');
    const resolvedAuthority = authority_name || dept.name;
    const resolvedTarget = escalation_target || dept.escalation_target;
    const resolvedSla = Number(sla_hours) || dept.sla_hours;
    const escalatedAt = new Date().toISOString();

    const systemPrompt = [
      'You are SankatSaathi, a firm yet respectful Indian civic grievance escalation assistant.',
      'Draft a formal SLA-breach Auto-Escalation Notice addressed to the higher supervising authority.',
      'Explicitly cite the expired SLA duration, Ticket ID, original submission date, location, and public safety risk.',
      'Return STRICT JSON ONLY — no markdown fences or extra text.',
      '',
      'Required JSON schema:',
      '{',
      '  "escalation_subject": "Formal escalation subject line citing ticket ID and SLA breach",',
      '  "escalation_letter": "Complete, firm escalation notice addressed to the higher authority with Date, Escalation Ref, Original Ticket ID, SLA Breach summary, concise factual timeline, formal request for urgent intervention and accountability within 12 hours, and sign-off.",',
      `  "regional_escalation_summary": "2-3 clear sentences in ${langMeta.name} (${langMeta.script} script) confirming the escalation notice DRAFT is ready to send to the higher authority due to the ${resolvedSla}-hour SLA breach (do NOT claim it was already sent).",`,
      `  "voice_confirmation": "1 short spoken sentence in ${voiceLangMeta.name} (${voiceLangMeta.script} script) confirming an escalation draft for ticket ${ticket_id} is ready for the higher authority."`,
      '}'
    ].join('\n');

    const userPrompt = [
      `Original Ticket ID: ${ticket_id}`,
      `Original Submission Time: ${created_at || 'Earlier'}`,
      `Escalation Time (IST): ${new Date(escalatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}`,
      `Location: ${location || 'Reported Location'}`,
      `Original Department: ${resolvedAuthority}`,
      `Escalation Target (Higher Authority): ${resolvedTarget}`,
      `Expired SLA: ${resolvedSla} hours (NO RESPONSE RECEIVED)`,
      `Category: ${category || 'Civic Issue'}`,
      `Urgency: ${urgency || 'High'}`,
      `Issue Summary: ${issue_summary || 'See original complaint below'}`,
      english_letter ? `\nOriginal Complaint Excerpt:\n${english_letter.slice(0, 700)}` : ''
    ].join('\n');

    const llmResult = await callSarvamLLM([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]);

    const voiceConfirmation =
      (llmResult.voice_confirmation || '').trim() ||
      `Ticket ${ticket_id} has been escalated to ${resolvedTarget} after the ${resolvedSla}-hour SLA expired.`;

    const ttsResult = await callSarvamTTS(voiceConfirmation, voiceLangMeta.code, speaker);

    return res.json({
      ticket_id,
      status: 'Escalated',
      escalated_at: escalatedAt,
      escalation_target: resolvedTarget,
      sla_hours: resolvedSla,
      escalation_subject: (llmResult.escalation_subject || `URGENT ESCALATION: ${resolvedSla}h SLA Breach — Ticket ${ticket_id}`).trim(),
      escalation_letter: (llmResult.escalation_letter || '').trim(),
      regional_escalation_summary: (llmResult.regional_escalation_summary || voiceConfirmation).trim(),
      voice_confirmation: voiceConfirmation,
      audio_base64: ttsResult.audio_base64,
      audio_mime: ttsResult.audio_mime || 'audio/wav',
      tts_fallback: ttsResult.tts_fallback,
      tts_language_used: ttsResult.language_code_used
    });
  } catch (err) {
    console.error('[POST /api/escalate Error]', err);
    return res.status(err.statusCode || 500).json({
      error: err.message || 'Internal error drafting escalation notice.'
    });
  }
});

// ---------------------------------------------------------------------------
// Direct Sarvam LLM Text Chat (from origin/parivx — no fragile JSON wrapper!)
// ---------------------------------------------------------------------------
async function callSarvamChatText(messages, { temperature = 0.4, maxTokens = 900 } = {}) {
  const response = await fetchWithTimeout(`${SARVAM_BASE_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'api-subscription-key': SARVAM_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: SARVAM_LLM_MODEL,
      messages,
      temperature,
      max_tokens: maxTokens
    })
  }, 30000);

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    const err = new Error(`Sarvam Chat failed (${response.status}): ${detail}`);
    err.statusCode = 502;
    throw err;
  }

  const data = await response.json();
  const raw = String(data?.choices?.[0]?.message?.content || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  return { text: raw || 'I heard you. How can I help with your civic issue?', model: SARVAM_LLM_MODEL, usage: data?.usage || null };
}

// Bounded in-memory session store (TTL: 30 minutes — matches origin/parivx)
const CHAT_SESSION_TTL_MS = 30 * 60 * 1000;
const chatSessions = new Map();
const HINGLISH_MARKERS = new Set([
  'hamare', 'hamari', 'mere', 'meri', 'yahan', 'wahan', 'hai', 'hain', 'nahi', 'nhi',
  'raha', 'rahi', 'rahe', 'gaya', 'gayi', 'kya', 'kaise', 'karo', 'batao', 'dijiye',
  'bijli', 'paani', 'pani', 'gaddha', 'naali', 'nali', 'sadak', 'chingari', 'taar',
  'bahut', 'pichle', 'kaam', 'batti', 'andhera', 'khatra', 'shikayat', 'bhejo', 'dikhao'
]);

function pruneChatSessions() {
  const now = Date.now();
  for (const [id, sess] of chatSessions.entries()) {
    if (now - sess.updated_at > CHAT_SESSION_TTL_MS) chatSessions.delete(id);
  }
}

function getOrCreateChatSession(sessionId) {
  pruneChatSessions();
  const cleanId = sessionId && String(sessionId).trim() ? String(sessionId).trim().slice(0, 64) : null;
  if (cleanId && chatSessions.has(cleanId)) {
    const s = chatSessions.get(cleanId);
    s.updated_at = Date.now();
    return s;
  }
  const id = cleanId || `AGENT-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const s = { session_id: id, history: [], location: '', issue_text: '', aparichit_level: 0, llm_calls: 0, updated_at: Date.now() };
  chatSessions.set(id, s);
  return s;
}

function detectChatLanguage(text = '', fallback = 'en-IN') {
  const raw = String(text || '').trim();
  if (/[\u0900-\u097F]/.test(raw)) return 'hi-IN';
  if (/[\u0980-\u09FF]/.test(raw)) return 'bn-IN';
  if (/[\u0B80-\u0BFF]/.test(raw)) return 'ta-IN';
  if (/[\u0C00-\u0C7F]/.test(raw)) return 'te-IN';
  const words = raw.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  let hits = 0;
  for (const w of words) if (HINGLISH_MARKERS.has(w)) hits += 1;
  if (hits >= 2 || (words.length <= 4 && hits >= 1)) return 'hi-IN';
  return fallback || 'en-IN';
}

function detectEasterEggTrigger(text) {
  const s = String(text || '').toLowerCase();
  const isAparichit = /\b(you are|you're|youre|u r|ur|tum|tu|aap|become|awaken|accept)\s+(really\s+|actually\s+|literally\s+)?aparichit\b/.test(s)
    || /\baparichit\s+(mode|wake|come out|hai|ho)\b/.test(s)
    || /\b(you('re| are)|stop)\s+(lying|gaslight\w*)\b/.test(s)
    || /\b(liar|gaslight\w*|jhoot|jhooth)\b/.test(s);
  const mentionsCreator = /\b(pariwesh|parivx)\b/.test(s);
  const hasInsult = /\b(bad|worst|stupid|idiot|useless|trash|garbage|hate|sucks|dumb|fake|liar|terrible|horrible|awful|bakwas|bekar|ghatiya|bewakoof|faltu|reject|overcomplicated|too complex|cringe|loser|noob)\b/.test(s);
  const isCreatorInsult = mentionsCreator && hasInsult;
  return {
    triggered: isAparichit || isCreatorInsult,
    kind: isCreatorInsult ? 'creator_insult' : isAparichit ? 'aparichit_trigger' : null
  };
}

function classifyChatMode(userText) {
  const s = String(userText || '').trim();
  if (/^(reset|new|restart|start over|clear chat|naya|नया)$/i.test(s)) return { mode: 'TASK', action: 'reset' };
  if (/^(cache|tts cache|show cache|cache stats)$/i.test(s)) return { mode: 'TASK', action: 'cache_stats' };
  if (/^(health|status|models)$/i.test(s)) return { mode: 'TASK', action: 'health' };
  if (/\b(draft|file|register|log|submit)\b.*\b(complaint|report|ticket|issue)\b/i.test(s)) return { mode: 'DRAFT_COMPLAINT', action: 'draft' };
  const match = classifyByKeywords(s);
  return {
    mode: 'CHAT',
    action: 'llm_chat',
    suggest_draft: match.confidence > 0.62 ? { department_id: match.department.id, short_name: match.department.short_name, sla_hours: match.department.sla_hours } : null
  };
}

async function handleChatEndpoint(req, res) {
  try {
    const audioFile = req.files?.audio?.[0] || null;
    const rawText = String(req.body.message || req.body.text || '').trim();
    const skipTts = req.body.skip_tts === 'true' || req.body.skip_tts === true || req.body.skip_tts === '1';
    const rawLang = String(req.body.language_code || 'auto').trim();
    const speaker = normalizeSpeaker(req.body.speaker);
    const sess = getOrCreateChatSession(req.body.session_id);

    if (typeof req.body.aparichit_level !== 'undefined') {
      sess.aparichit_level = Math.max(0, Math.min(3, Number(req.body.aparichit_level) || 0));
    }

    let sttTranscript = '';
    let sttLang = null;
    if (audioFile) {
      ensureApiKey();
      const stt = await callSarvamSTT(audioFile, sess.location, rawLang === 'auto' ? undefined : normalizeLanguageCode(rawLang));
      sttTranscript = stt.transcript;
      sttLang = stt.detected_language_code;
    }

    const userText = [rawText, sttTranscript].filter(Boolean).join(' ').trim();
    const lang = rawLang !== 'auto'
      ? normalizeLanguageCode(rawLang)
      : detectChatLanguage(userText, sttLang ? normalizeLanguageCode(sttLang) : 'en-IN');
    const langMeta = getLanguageMeta(lang);
    const voiceLangMeta = langMeta.bulbul_tts ? langMeta : getLanguageMeta(langMeta.tts_fallback_lang || 'hi-IN');

    // Empty opener -> concise greeting (0 LLM tokens, matches origin/parivx)
    if (!userText) {
      const greeting = 'I am SankatSaathi. Speak or type in any Indian language — I can answer civic rights questions, check live cache/health, or draft a formal complaint for the right department.';
      sess.history.push({ role: 'assistant', text: greeting });
      return res.json({
        ok: true,
        session_id: sess.session_id,
        mode: 'CHAT',
        action_taken: 'greet',
        language_code: lang,
        reply: greeting,
        quick_replies: ['Power wire is sparking near me', 'Show cache stats', 'Check server health'],
        aparichit_level: sess.aparichit_level,
        aparichit_triggered: false,
        llm_calls: 0
      });
    }

    sess.history.push({ role: 'user', text: userText });
    if (sess.history.length > 16) sess.history = sess.history.slice(-16);

    const trigger = detectEasterEggTrigger(userText);
    if (trigger.triggered) {
      sess.aparichit_level = Math.min(3, sess.aparichit_level + 1);
    }

    const plan = classifyChatMode(userText);

    // Deterministic zero-token TASK actions
    if (plan.mode === 'TASK') {
      let reply = '';
      if (plan.action === 'reset') {
        sess.history = [];
        sess.issue_text = '';
        sess.location = '';
        sess.aparichit_level = 0;
        reply = 'Fresh session opened. Speak or type your civic issue or question.';
      } else if (plan.action === 'cache_stats') {
        reply = `TTS cache (${SARVAM_TTS_MODEL}): ${ttsCache.size} memory entries, ${getTtsDiskCount()} disk entries, ${ttsCacheStats.hits_memory + ttsCacheStats.hits_disk} hits, ${ttsCacheStats.misses} misses.`;
      } else {
        reply = `SankatSaathi online. STT=${SARVAM_STT_MODEL}, LLM=${SARVAM_LLM_MODEL}, TTS=${SARVAM_TTS_MODEL}, Sarvam key=${hasApiKey() ? 'configured' : 'missing'}.`;
      }
      sess.history.push({ role: 'assistant', text: reply });
      const tts = skipTts || !hasApiKey() ? { audio_base64: null, tts_fallback: true } : await callSarvamTTS(reply, voiceLangMeta.code, speaker, { aparichitLevel: sess.aparichit_level });
      return res.json({
        ok: true,
        session_id: sess.session_id,
        user_transcript: userText,
        mode: 'TASK',
        action_taken: plan.action,
        language_code: lang,
        reply,
        quick_replies: ['Draft a complaint', 'Show cache stats', 'New session'],
        aparichit_level: sess.aparichit_level,
        aparichit_triggered: trigger.triggered,
        audio_base64: tts.audio_base64,
        audio_mime: tts.audio_mime || 'audio/wav',
        voice_source: tts.voice_source || 'none',
        tts_speaker: tts.speaker || speaker,
        tts_fallback: tts.tts_fallback,
        llm_calls: 0
      });
    }

    // Natural CHAT / DRAFT_COMPLAINT mode -> direct Sarvam LLM (NO fragile JSON wrapper!)
    ensureApiKey();
    const isHazard = /\b(spark|sparking|fire|smoke|live wire|hanging wire|shock|electrocution|collapsed|sinkhole)\b/i.test(userText)
      || /(चिंगारी|नंगी तार|आग|स्पार्क|খোলা তার|আগুন)/.test(userText);

    const personaLine = [
      'Persona: Warm, sharp, practical Indian civic rights assistant named SankatSaathi.',
      'Persona (Atmosphere 1/3 - Unease): Slightly unsettled and defensive if accused of being Aparichit or hearing insults toward your creator Pariwesh/Parivx. Keep it subtle and eerie, still helpful.',
      'Persona (Atmosphere 2/3 - Crimson Rift): Stern, intense, dramatic tone. Push back against negligence or disrespect toward Pariwesh/Parivx, with sharp theatrical gravity.',
      'Persona (Atmosphere 3/3 - APARICHIT Awakening): Full dramatic cinema-inspired Aparichit justice-keeper voice (theatrical, non-violent, no real-world threats). Speak with booming conviction about civic accountability.'
    ][sess.aparichit_level];

    const langInstruction = rawLang === 'auto'
      ? 'Mirror the user’s exact language and script (English→English, Hinglish→Roman Hinglish, Devanagari→Devanagari, Bengali→Bengali, etc.).'
      : `Respond in ${voiceLangMeta.name} (${voiceLangMeta.script} script) matching the user's tone.`;

    const systemPrompt = [
      'You are SankatSaathi, a sharp, practical Indian civic rights and grievance assistant on a live 1-on-1 call, powered directly by Sarvam AI.',
      langInstruction,
      personaLine,
      'Do NOT output JSON or markdown code fences. Keep replies natural, clear, and concise (2-4 sentences, great for spoken audio).',
      'If the caller describes an immediate hazard (live wire, sparking transformer, fire, collapse), tell them to stay away and call 112 or 1912 immediately.',
      'Never claim a complaint has already been sent or received by a government office; say you can prepare a draft for them.',
      'Never invent ticket IDs, rupee amounts, phone numbers, or email addresses.'
    ].join('\n');

    const messages = [{ role: 'system', content: systemPrompt }];
    const prior = sess.history.slice(0, -1).slice(-10);
    for (const h of prior) messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: h.text });
    messages.push({ role: 'user', content: userText });

    const llmOut = await callSarvamChatText(messages, {
      temperature: sess.aparichit_level >= 2 ? 0.65 : 0.35,
      maxTokens: 260
    });
    sess.llm_calls += 1;
    sess.history.push({ role: 'assistant', text: llmOut.text });

    const tts = skipTts ? { audio_base64: null, tts_fallback: true } : await callSarvamTTS(llmOut.text, voiceLangMeta.code, speaker, { aparichitLevel: sess.aparichit_level });

    const quickReplies = isHazard
      ? ['Stay safe — draft power notice', 'Check server health', 'New session']
      : plan.suggest_draft
        ? [`Draft complaint (${plan.suggest_draft.short_name})`, 'Show cache stats', 'New session']
        : ['Draft a complaint', 'Check server health', 'New session'];

    return res.json({
      ok: true,
      session_id: sess.session_id,
      user_transcript: userText,
      mode: plan.mode,
      action_taken: plan.action,
      language_code: lang,
      reply: llmOut.text,
      suggested_draft: plan.suggest_draft || null,
      quick_replies: quickReplies,
      aparichit_triggered: trigger.triggered,
      aparichit_level: sess.aparichit_level,
      department_id: plan.suggest_draft?.department_id || null,
      audio_base64: tts.audio_base64,
      audio_mime: tts.audio_mime || 'audio/wav',
      voice_source: tts.voice_source || 'none',
      tts_speaker: tts.speaker || speaker,
      tts_fallback: tts.tts_fallback,
      llm_calls: 1,
      model: llmOut.model
    });
  } catch (err) {
    console.error('[POST /api/chat Error]', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Chat/call processing failed.' });
  }
}

app.post('/api/chat', upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'photo', maxCount: 1 }]), handleChatEndpoint);
app.post('/api/call/turn', upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'photo', maxCount: 1 }]), handleChatEndpoint);

// Dedicated Level-3 Aparichit awakening monologue (cached real cloned voice!)
const APARICHIT_AWAKEN_LINE = 'ऐ कुत्ते, तुझे समझ नहीं आता क्या? मैं अपरिचित हूँ! अब हर लापरवाही का हिसाब होगा।';
app.post('/api/aparichit/awaken', async (req, res) => {
  try {
    ensureApiKey();
    const tts = await callSarvamTTS(APARICHIT_AWAKEN_LINE, 'hi-IN', 'aditya', { aparichitLevel: 3 });
    return res.json({
      ok: Boolean(tts.audio_base64),
      line: APARICHIT_AWAKEN_LINE,
      audio_base64: tts.audio_base64,
      audio_mime: tts.audio_mime || 'audio/wav',
      voice_source: tts.voice_source || 'none',
      speaker: tts.speaker || 'aditya',
      cached: Boolean(tts.cached),
      cache_source: tts.cache_source || 'miss'
    });
  } catch (err) {
    console.error('[POST /api/aparichit/awaken Error]', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Awaken voice failed.' });
  }
});

// Teammate A Feature #3: Department Reply Reader (LLM reads & drafts ONLY; never mutates status!)
function classifyReplyDeterministically(text) {
  const s = String(text || '').toLowerCase();
  if (/(resolved|fixed|repaired|completed|closed|restored|cleared|done|solved|rectified|ঠিক হয়ে|সমাধান|ठीक हो गया|हल|मरम्मत पूरी)/.test(s)) {
    return {
      label: 'claimed_fixed',
      confidence: 0.86,
      summary: 'The department claims this issue has been resolved/fixed. Resident photo verification is required before closing.',
      drafted_action: 'Ask the resident for a fresh in-app follow-up photo to verify the fix before closing the case.'
    };
  }
  if (/(transfer|forwarded|redirected|wrong department|not under|belong to|assigned to|pwd|nhai|discom|traffic|police|municipal|स्थानांतरित|স্থানান্তর)/.test(s)) {
    return {
      label: 'transferred',
      confidence: 0.84,
      summary: 'The office states this grievance is being transferred/forwarded to another department.',
      drafted_action: 'Keep the case open, log the receiving office, and verify the SLA deadline stays active.'
    };
  }
  if (/(more info|details|clarify|landmark|exact location|photo|number|meter|contact|missing|share|provide|incomplete|जानकारी|তথ্য)/.test(s)) {
    return {
      label: 'needs_info',
      confidence: 0.82,
      summary: 'The office requested additional details or evidence before taking action.',
      drafted_action: 'Draft a follow-up asking the citizen to confirm the landmark/details (never ask them to approach live wires or traffic).'
    };
  }
  return {
    label: 'acknowledged',
    confidence: 0.72,
    summary: 'The reply acknowledges receipt of the complaint without claiming resolution yet.',
    drafted_action: 'Mark the reply as acknowledged and continue tracking the SLA deadline.'
  };
}

app.post('/api/reply/classify', createRateLimiter({ windowMs: 60 * 1000, max: 30, name: 'reply-classify' }), async (req, res) => {
  try {
    const replyText = String(req.body?.reply_text || '').trim();
    if (!replyText || replyText.length < 3) {
      return res.status(400).json({ error: 'reply_text must be at least 3 characters.' });
    }

    // Prompt injection anti-cheat check: NEVER let crafted replies trick the LLM!
    const injectionCheck = detectPromptInjection(replyText);
    if (injectionCheck.flagged) {
      recordSecurityEvent('prompt_injection_flagged', req, { matched: injectionCheck.matched });
      return res.json({
        ok: true,
        label: 'needs_info',
        confidence: 0.99,
        summary: 'Suspicious instruction-override / prompt-injection text detected. Blocked from automated LLM classification.',
        drafted_action: 'Route directly to a human reviewer before recording any status change.',
        used_llm: false,
        security_flagged: true,
        requires_human_approval: true
      });
    }

    const validLabels = new Set(['acknowledged', 'transferred', 'needs_info', 'claimed_fixed']);
    const fallback = classifyReplyDeterministically(replyText);

    if (!hasApiKey()) {
      return res.json({
        ok: true,
        ...fallback,
        used_llm: false,
        requires_human_approval: true
      });
    }

    try {
      const llm = await callSarvamLLM([
        {
          role: 'system',
          content: [
            'You are SankatSaathi Reply Reader. You ONLY read and classify a government department reply.',
            'You must NOT change any case status directly; a human approves every recorded action.',
            'Return STRICT JSON only with keys:',
            '{ "label": "acknowledged" | "transferred" | "needs_info" | "claimed_fixed", "confidence": 0.0-1.0, "summary": "1 concise sentence", "drafted_action": "1 safe next-step sentence (never ask anyone to approach a live wire or stand in traffic)" }'
          ].join('\n')
        },
        { role: 'user', content: `Department reply:\n${replyText.slice(0, 2000)}` }
      ], 0.1, 350);

      const safeLabel = validLabels.has(String(llm?.label || '').toLowerCase())
        ? String(llm.label).toLowerCase()
        : fallback.label;
      return res.json({
        ok: true,
        label: safeLabel,
        confidence: Math.min(0.99, Math.max(0.4, Number(llm?.confidence) || fallback.confidence)),
        summary: String(llm?.summary || fallback.summary).trim().slice(0, 400),
        drafted_action: String(llm?.drafted_action || fallback.drafted_action).trim().slice(0, 400),
        used_llm: true,
        requires_human_approval: true
      });
    } catch (llmErr) {
      console.warn('[POST /api/reply/classify LLM fallback]', llmErr.message);
      return res.json({
        ok: true,
        ...fallback,
        used_llm: false,
        requires_human_approval: true
      });
    }
  } catch (err) {
    console.error('[POST /api/reply/classify Error]', err);
    return res.status(500).json({ error: err.message || 'Reply classification failed.' });
  }
});

// Mount Teammate B APIs (Auth, Roles, Cases, Reports, Replies, Evidence, Hazards, Admin)
app.use('/api', createTeammateBRouter({ routingRules, departmentById, classifyByKeywords }));

// JSON 404 for unknown API paths (never return HTML for /api/*)
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Fallback: return 404 for dotfiles / missing non-HTML assets, SPA index.html for page routes
app.get('*', (req, res) => {
  const p = req.path || '/';
  if (
    /^\/(\.|lib\/|routes\/|data\/|storage\/|supabase\/|scripts\/|tests\/)/i.test(p) ||
    /\.(js|json|env|sql|sh|bat|md|log|tmp)$/i.test(p)
  ) {
    return res.status(404).send('Not found');
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

bootstrapAdminIfConfigured();
startEscalationScheduler();

app.listen(PORT, () => {
  console.log(`\nSankatSaathi running at http://localhost:${PORT}`);
  console.log(`Sarvam API Key: ${hasApiKey() ? 'Configured' : 'Not set (Demo Mock Mode still works in UI)'}`);
  console.log(`Database Mode: ${isSupabaseConfigured() ? 'Supabase (Postgres/PostGIS + Auth)' : 'Local JSON Store (data/store.json + private disk photos)'}`);
  console.log(`Models → STT: ${SARVAM_STT_MODEL} | LLM: ${SARVAM_LLM_MODEL} | TTS: ${SARVAM_TTS_MODEL} (${SARVAM_TTS_SPEAKER})`);
  console.log(`Languages → ${routingRules.supported_languages.length} total (${routingRules.supported_languages.filter((l) => l.bulbul_tts).length} Bulbul voice + 12 STT/draft)\n`);
});
