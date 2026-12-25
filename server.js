'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// ---------------------------------------------------------------------------
// Configuration & Routing Matrix
// ---------------------------------------------------------------------------
const SARVAM_BASE_URL = (process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai').replace(/\/$/, '');
const SARVAM_API_KEY = (process.env.SARVAM_API_KEY || '').trim();
const SARVAM_STT_MODEL = process.env.SARVAM_STT_MODEL || 'saaras:v1';
const SARVAM_LLM_MODEL = process.env.SARVAM_LLM_MODEL || 'sarvam-m';
const SARVAM_TTS_MODEL = process.env.SARVAM_TTS_MODEL || 'bulbul:v1';
const SARVAM_TTS_SPEAKER = process.env.SARVAM_TTS_SPEAKER || 'meera';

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
app.use(express.static(__dirname));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function ensureApiKey() {
  if (!SARVAM_API_KEY || SARVAM_API_KEY === 'your_sarvam_api_subscription_key_here') {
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

function normalizeLanguageCode(code) {
  return LANGUAGE_MAP[code] ? code : 'hi-IN';
}

function extractJsonObject(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('LLM returned an empty response.');
  }
  // Strip optional reasoning blocks (<think>...</think>) or markdown code fences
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

// ---------------------------------------------------------------------------
// Sarvam AI API Clients
// ---------------------------------------------------------------------------
async function callSarvamSTT(audioFile, locationHint) {
  const formData = new FormData();
  const mimeType = audioFile.mimetype || 'audio/webm';
  const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp3') ? 'mp3' : 'webm';
  const filename = audioFile.originalname || `complaint.${ext}`;
  formData.append('file', new Blob([audioFile.buffer], { type: mimeType }), filename);
  formData.append('model', SARVAM_STT_MODEL);
  if (locationHint) {
    formData.append('prompt', `Indian civic complaint near ${locationHint}.`);
  }

  const response = await fetch(`${SARVAM_BASE_URL}/speech-to-text-translate`, {
    method: 'POST',
    headers: { 'api-subscription-key': SARVAM_API_KEY },
    body: formData
  });

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    const err = new Error(`Sarvam STT failed (${response.status}): ${detail}`);
    err.statusCode = 502;
    throw err;
  }

  const data = await response.json();
  return {
    transcript: (data.transcript || '').trim(),
    detected_language_code: data.language_code || null
  };
}

async function callSarvamLLM(messages, temperature = 0.2, maxTokens = 1400) {
  const response = await fetch(`${SARVAM_BASE_URL}/v1/chat/completions`, {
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
  });

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    const err = new Error(`Sarvam LLM failed (${response.status}): ${detail}`);
    err.statusCode = 502;
    throw err;
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  return extractJsonObject(content);
}

async function callSarvamTTS(text, languageCode) {
  if (!text) return { audio_base64: null, tts_fallback: true };

  const speaker = routingRules.supported_languages.find((l) => l.code === languageCode)?.tts_speaker || SARVAM_TTS_SPEAKER;
  const payload = {
    inputs: [text.slice(0, 480)],
    target_language_code: languageCode,
    speaker,
    model: SARVAM_TTS_MODEL,
    enable_preprocessing: true
  };

  try {
    const response = await fetch(`${SARVAM_BASE_URL}/text-to-speech`, {
      method: 'POST',
      headers: {
        'api-subscription-key': SARVAM_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const detail = await parseErrorBody(response);
      console.warn(`[Sarvam TTS Warning] ${response.status}: ${detail}`);
      return { audio_base64: null, tts_fallback: true, tts_error: detail };
    }

    const data = await response.json();
    const audioBase64 = Array.isArray(data.audios) ? data.audios[0] : data.audio || null;
    return {
      audio_base64: audioBase64,
      audio_mime: 'audio/wav',
      tts_fallback: !audioBase64
    };
  } catch (err) {
    console.warn(`[Sarvam TTS Warning] ${err.message}`);
    return { audio_base64: null, tts_fallback: true, tts_error: err.message };
  }
}

// ---------------------------------------------------------------------------
// API Routes
// ---------------------------------------------------------------------------
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'SankatSaathi API',
    sarvam_key_configured: Boolean(SARVAM_API_KEY && SARVAM_API_KEY !== 'your_sarvam_api_subscription_key_here'),
    models: {
      stt: SARVAM_STT_MODEL,
      llm: SARVAM_LLM_MODEL,
      tts: SARVAM_TTS_MODEL
    },
    departments: routingRules.departments.length
  });
});

app.get('/api/rules', (req, res) => {
  res.json(routingRules);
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
      const langMeta = LANGUAGE_MAP[languageCode];

      if (!audioFile && !rawText) {
        return res.status(400).json({
          error: 'Please provide either a voice recording or a text description of the civic issue.'
        });
      }

      // Step 1: Voice → Text / Translation (Sarvam Saaras STT)
      let sttTranscript = '';
      let detectedLanguage = null;
      if (audioFile) {
        const sttResult = await callSarvamSTT(audioFile, location);
        sttTranscript = sttResult.transcript;
        detectedLanguage = sttResult.detected_language_code;
      }

      const combinedComplaint = [rawText, sttTranscript].filter(Boolean).join('\n').trim();
      if (!combinedComplaint) {
        return res.status(422).json({
          error: 'Could not extract any complaint text from the recording. Please try speaking clearly or typing the issue.'
        });
      }

      // Step 2: Classify, route & draft formal complaint (Sarvam LLM sarvam-m)
      const ticketId = generateTicketId();
      const createdAt = new Date().toISOString();
      const readableDate = new Date(createdAt).toLocaleString('en-IN', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Asia/Kolkata'
      });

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
        `  "regional_summary": "Clear, reassuring 3-4 sentence summary written in ${langMeta.name} (${langMeta.scriptHint}) explaining which authority received the complaint, the SLA hours, and escalation path.",`,
        `  "voice_confirmation": "Exactly 1 warm, natural spoken sentence in ${langMeta.name} (${langMeta.scriptHint}) confirming ticket ${ticketId} has been routed to the authority and stating the SLA hours."`,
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
        (languageCode === 'bn-IN'
          ? `আপনার অভিযোগ ${ticketId} সফলভাবে ${matchedDept.regional_names['bn-IN']}-এ পাঠানো হয়েছে, সমাধানের সময়সীমা ${matchedDept.sla_hours} ঘণ্টা।`
          : languageCode === 'hi-IN'
            ? `आपकी शिकायत ${ticketId} सफलतापूर्वक ${matchedDept.regional_names['hi-IN']} को भेज दी गई है, समाधान की समय-सीमा ${matchedDept.sla_hours} घंटे है।`
            : `Your complaint ${ticketId} has been routed to ${matchedDept.short_name} with a ${matchedDept.sla_hours}-hour SLA.`);

      // Step 3: Spoken confirmation (Sarvam Bulbul TTS)
      const ttsResult = await callSarvamTTS(voiceConfirmation, languageCode);

      return res.json({
        ticket_id: ticketId,
        created_at: createdAt,
        status: 'Submitted',
        language_code: languageCode,
        detected_language_code: detectedLanguage,
        location,
        raw_text: rawText,
        transcript: sttTranscript,
        has_photo: Boolean(photoFile),
        department_id: matchedDept.id,
        routed_authority: {
          id: matchedDept.id,
          name: matchedDept.name,
          short_name: matchedDept.short_name,
          regional_name: matchedDept.regional_names[languageCode] || matchedDept.name,
          sla_hours: matchedDept.sla_hours,
          escalation_target: matchedDept.escalation_target,
          regional_escalation_target: matchedDept.regional_escalation_targets[languageCode] || matchedDept.escalation_target,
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
        pipeline_meta: {
          mode: 'live',
          stt_used: Boolean(audioFile),
          stt_model: audioFile ? SARVAM_STT_MODEL : null,
          llm_model: SARVAM_LLM_MODEL,
          tts_model: SARVAM_TTS_MODEL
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
      language_code
    } = req.body || {};

    if (!ticket_id) {
      return res.status(400).json({ error: 'ticket_id is required to draft an escalation notice.' });
    }

    const dept = departmentById.get(department_id) || classifyByKeywords(category || issue_summary || '').department;
    const langCode = normalizeLanguageCode(language_code);
    const langMeta = LANGUAGE_MAP[langCode];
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
      `  "regional_escalation_summary": "2-3 clear sentences in ${langMeta.name} (${langMeta.scriptHint}) confirming the escalation notice has been drafted for the higher authority due to the ${resolvedSla}-hour SLA breach.",`,
      `  "voice_confirmation": "1 short spoken sentence in ${langMeta.name} (${langMeta.scriptHint}) confirming ticket ${ticket_id} has been escalated to the higher authority."`,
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

    const ttsResult = await callSarvamTTS(voiceConfirmation, langCode);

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
      tts_fallback: ttsResult.tts_fallback
    });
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
  console.log(`\nSankatSaathi running at http://localhost:${PORT}`);
  console.log(`Sarvam API Key: ${SARVAM_API_KEY && SARVAM_API_KEY !== 'your_sarvam_api_subscription_key_here' ? 'Configured' : 'Not set (Demo Mock Mode still works in UI)'}`);
  console.log(`Models → STT: ${SARVAM_STT_MODEL} | LLM: ${SARVAM_LLM_MODEL} | TTS: ${SARVAM_TTS_MODEL}\n`);
});
