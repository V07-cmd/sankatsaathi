'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');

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
// Middleware
// ---------------------------------------------------------------------------
app.use(cors());
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));
app.use(express.static(__dirname));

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
  const raw = `${SARVAM_TTS_MODEL}|${ttsLang}|${speaker}|${trimmedText}`;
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
async function callSarvamSTT(audioFile, locationHint, languageCode) {
  const formData = new FormData();
  const mimeType = audioFile.mimetype || 'audio/webm';
  const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp3') ? 'mp3' : 'webm';
  const filename = audioFile.originalname || `complaint.${ext}`;
  formData.append('file', new Blob([audioFile.buffer], { type: mimeType }), filename);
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

async function callSarvamTTS(text, requestedLangCode, requestedSpeaker) {
  if (!text) return { audio_base64: null, tts_fallback: true, cache_source: 'none' };

  const langMeta = getLanguageMeta(requestedLangCode);
  // If language doesn't have GA Bulbul voice, use configured fallback language (e.g., hi-IN / bn-IN / mr-IN)
  const ttsLang = langMeta.bulbul_tts ? langMeta.code : (langMeta.tts_fallback_lang || 'hi-IN');
  const speaker = normalizeSpeaker(requestedSpeaker || langMeta.tts_speaker);
  const trimmedText = String(text).trim().slice(0, 1200);
  const cacheKey = makeTtsCacheKey(ttsLang, speaker, trimmedText);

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

  const payload =
    SARVAM_TTS_MODEL === 'bulbul:v3' || SARVAM_TTS_MODEL === 'bulbul:v4-flash'
      ? {
          text: trimmedText,
          target_language_code: ttsLang,
          speaker,
          model: SARVAM_TTS_MODEL
        }
      : {
          inputs: [trimmedText.slice(0, 480)],
          target_language_code: ttsLang,
          speaker,
          model: SARVAM_TTS_MODEL,
          enable_preprocessing: true
        };

  const fetchPromise = (async () => {
    try {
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
        console.warn(`[Sarvam TTS Warning] ${ttsLang}/${speaker} ${response.status}: ${detail}`);
        return { audio_base64: null, tts_fallback: true, tts_error: detail, language_code_used: ttsLang, cache_source: 'miss' };
      }

      const data = await response.json();
      const audioBase64 = Array.isArray(data.audios) ? data.audios[0] : data.audio || null;
      const result = {
        audio_base64: audioBase64,
        audio_mime: 'audio/wav',
        language_code_used: ttsLang,
        language_fallback_used: ttsLang !== langMeta.code,
        speaker,
        model: SARVAM_TTS_MODEL,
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
  const ranked = isPlaceQuery
    ? deduped.sort((a, b) => (a.source === 'OpenStreetMap' ? -1 : b.source === 'OpenStreetMap' ? 1 : 0))
    : deduped.sort((a, b) => (a.source === 'Wikipedia' ? -1 : b.source === 'Wikipedia' ? 1 : 0));
  const finalResults = ranked.slice(0, 5);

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
        status: 'Draft Ready',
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
// One-on-One Multilingual Agentic Voice Call (with Aparichit easter-egg detection)
// ---------------------------------------------------------------------------
function detectEasterEggTrigger(text) {
  const s = String(text || '').toLowerCase();
  const isAparichit = /\b(you are|you're|u r|tum|tu|aap)\s+(really\s+|actually\s+)?aparichit\b/.test(s)
    || /\b(become|awaken|accept)\s+aparichit\b/.test(s)
    || /\baparichit\s+(mode|wake|come out)\b/.test(s);
  const mentionsCreator = /\b(pariwesh|parivx)\b/.test(s);
  const hasInsult = /\b(bad|worst|stupid|idiot|useless|trash|garbage|hate|sucks|dumb|fake|liar|terrible|horrible|awful|bakwas|bekar|ghatiya|bewakoof|faltu|reject|overcomplicated|too complex)\b/.test(s);
  const isCreatorInsult = mentionsCreator && hasInsult;
  return {
    triggered: isAparichit || isCreatorInsult,
    kind: isCreatorInsult ? 'creator_insult' : isAparichit ? 'aparichit_trigger' : null
  };
}

app.post('/api/call/turn', upload.fields([{ name: 'audio', maxCount: 1 }]), async (req, res) => {
  try {
    ensureApiKey();
    const audioFile = req.files?.audio?.[0] || null;
    const rawText = String(req.body.text || '').trim();
    const languageCode = normalizeLanguageCode(req.body.language_code);
    const speaker = normalizeSpeaker(req.body.speaker);
    const currentLevel = Math.max(0, Math.min(3, Number(req.body.aparichit_level) || 0));
    const langMeta = getLanguageMeta(languageCode);
    const voiceLangMeta = langMeta.bulbul_tts ? langMeta : getLanguageMeta(langMeta.tts_fallback_lang || 'hi-IN');

    let history = [];
    try {
      const parsed = typeof req.body.history === 'string' ? JSON.parse(req.body.history) : req.body.history;
      if (Array.isArray(parsed)) history = parsed.slice(-8);
    } catch {}

    let userTranscript = rawText;
    if (audioFile) {
      const stt = await callSarvamSTT(audioFile, '', languageCode);
      userTranscript = [rawText, stt.transcript].filter(Boolean).join(' ').trim();
    }
    if (!userTranscript) {
      return res.status(400).json({ error: 'Please speak or type a message for the call.' });
    }

    const trigger = detectEasterEggTrigger(userTranscript);
    const nextLevel = trigger.triggered ? Math.min(3, currentLevel + 1) : currentLevel;

    const personaTone = [
      'Level 0 (Normal): Warm, calm, helpful Indian civic assistant named SankatSaathi.',
      'Level 1 (Uneasy): Slightly puzzled and defensive when accused of being Aparichit or hearing disrespect toward your creator Pariwesh/Parivx. Still polite, faintly eerie pause.',
      'Level 2 (Crimson Shift): Stern, intense, theatrical voice. Question why the caller doubts justice or disrespects Pariwesh/Parivx. Still helpful, clearly dramatic.',
      'Level 3 (Aparichit Awakening): Dramatic, booming, theatrical movie-inspired justice-keeper persona (non-violent, dramatic cinema flair only—no threats of real harm). Declare that negligence and disrespect for civic duty will not be ignored.'
    ][nextLevel];

    const systemPrompt = [
      'You are SankatSaathi on a live one-on-one multilingual phone call with an Indian citizen.',
      `Speak concisely (1-3 natural spoken sentences) in ${voiceLangMeta.name} (${voiceLangMeta.script} script).`,
      'If the caller reports a civic issue, acknowledge the department/SLA honestly (say you can prepare a draft, never claim it was already sent to a government office).',
      'If the caller mentions live wires, sparking transformers, or fire, tell them to stay away and call 112 or 1912 immediately.',
      `Current persona state: ${personaTone}`,
      'Return STRICT JSON ONLY:',
      '{"reply":"spoken response","intent":"complaint|question|casual|aparichit_trigger|creator_insult","department_id":"municipal|electricity|pwd|traffic|null"}'
    ].join('\n');

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history.map((h) => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content || '').slice(0, 400) })),
      { role: 'user', content: userTranscript }
    ];

    const llm = await callSarvamLLM(messages, nextLevel >= 2 ? 0.65 : 0.35, 350);
    const reply = String(llm.reply || 'I heard you. How can I help with your civic issue?').trim();
    const tts = await callSarvamTTS(reply, voiceLangMeta.code, speaker);

    return res.json({
      ok: true,
      user_transcript: userTranscript,
      reply,
      intent: trigger.kind || llm.intent || 'casual',
      aparichit_triggered: trigger.triggered,
      aparichit_level: nextLevel,
      department_id: departmentById.has(llm.department_id) ? llm.department_id : null,
      audio_base64: tts.audio_base64,
      audio_mime: tts.audio_mime || 'audio/wav',
      tts_fallback: tts.tts_fallback
    });
  } catch (err) {
    console.error('[POST /api/call/turn Error]', err);
    return res.status(err.statusCode || 500).json({ error: err.message || 'Voice call turn failed.' });
  }
});

// Fallback to frontend SPA entry
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\nSankatSaathi running at http://localhost:${PORT}`);
  console.log(`Sarvam API Key: ${hasApiKey() ? 'Configured' : 'Not set (Demo Mock Mode still works in UI)'}`);
  console.log(`Models → STT: ${SARVAM_STT_MODEL} | LLM: ${SARVAM_LLM_MODEL} | TTS: ${SARVAM_TTS_MODEL} (${SARVAM_TTS_SPEAKER})`);
  console.log(`Languages → ${routingRules.supported_languages.length} total (${routingRules.supported_languages.filter((l) => l.bulbul_tts).length} Bulbul voice + 12 STT/draft)\n`);
});
