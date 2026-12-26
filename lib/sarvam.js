'use strict';

function getConfig() {
  const baseUrl = (process.env.SARVAM_BASE_URL || 'https://api.sarvam.ai').replace(/\/$/, '');
  const apiKey = (process.env.SARVAM_API_KEY || '').trim();
  return {
    baseUrl,
    apiKey,
    sttModel: process.env.SARVAM_STT_MODEL || 'saaras:v1',
    llmModel: process.env.SARVAM_LLM_MODEL || 'sarvam-105b-conversations',
    ttsModel: process.env.SARVAM_TTS_MODEL || 'bulbul:v3',
    ttsSpeaker: process.env.SARVAM_TTS_SPEAKER || 'priya',
    visionModel: process.env.SARVAM_VISION_MODEL || 'sarvam-vision',
    customVoiceId: (process.env.SARVAM_APARICHIT_VOICE_ID || process.env.SARVAM_CUSTOM_VOICE_ID || '').trim()
  };
}

function isApiKeyConfigured() {
  const { apiKey } = getConfig();
  return Boolean(
    apiKey &&
      apiKey !== 'your_sarvam_api_key_here' &&
      apiKey !== 'your_sarvam_api_subscription_key_here'
  );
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

/**
 * Voice STT using Sarvam Saaras (saaras:v1).
 */
async function callSarvamSTT(audioFile, locationHint) {
  const cfg = getConfig();
  const formData = new FormData();
  const mimeType = audioFile.mimetype || 'audio/webm';
  const ext = mimeType.includes('wav')
    ? 'wav'
    : mimeType.includes('ogg')
      ? 'ogg'
      : mimeType.includes('mp3')
        ? 'mp3'
        : 'webm';
  const filename = audioFile.originalname || `complaint.${ext}`;
  formData.append('file', new Blob([audioFile.buffer], { type: mimeType }), filename);
  formData.append('model', cfg.sttModel);
  if (locationHint) {
    formData.append('prompt', `Indian civic complaint near ${locationHint}.`);
  }

  const response = await fetch(`${cfg.baseUrl}/speech-to-text-translate`, {
    method: 'POST',
    headers: { 'api-subscription-key': cfg.apiKey },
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

/**
 * Optional Sarvam Vision helper: extracts pole/shop IDs, visible damage, and hazard cues.
 * Always falls back gracefully if Vision endpoint/model is unavailable.
 */
async function callSarvamVision(photoFile, contextHint = '') {
  if (!photoFile) return { vision_used: false, summary: null, extracted_ids: [], hazards: [] };

  if (!isApiKeyConfigured()) {
    return {
      vision_used: false,
      vision_fallback: true,
      summary: 'Photo attached (Sarvam Vision skipped: API key not configured).',
      extracted_ids: [],
      hazards: []
    };
  }

  const cfg = getConfig();
  try {
    const base64Image = photoFile.buffer.toString('base64');
    const mimeType = photoFile.mimetype || 'image/jpeg';

    const response = await fetch(`${cfg.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'api-subscription-key': cfg.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: cfg.visionModel,
        temperature: 0.1,
        max_tokens: 280,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Inspect this Indian civic issue photo${contextHint ? ` (${contextHint})` : ''}. Return strict JSON: {"asset_ids":["..."],"visible_damage":"short description","hazards":["..."]}.`
              },
              {
                type: 'image_url',
                image_url: { url: `data:${mimeType};base64,${base64Image}` }
              }
            ]
          }
        ]
      })
    });

    if (!response.ok) {
      const detail = await parseErrorBody(response);
      console.warn(`[Sarvam Vision Warning] ${response.status}: ${detail}`);
      return {
        vision_used: false,
        vision_fallback: true,
        summary: 'Photo attached (Sarvam Vision unavailable, continuing with text/audio).',
        extracted_ids: [],
        hazards: [],
        vision_error: detail
      };
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const parsed = extractJsonObject(content);
    return {
      vision_used: true,
      vision_fallback: false,
      summary: parsed.visible_damage || 'Visual damage cue extracted.',
      extracted_ids: Array.isArray(parsed.asset_ids) ? parsed.asset_ids.filter(Boolean) : [],
      hazards: Array.isArray(parsed.hazards) ? parsed.hazards.filter(Boolean) : []
    };
  } catch (err) {
    console.warn(`[Sarvam Vision Warning] ${err.message}`);
    return {
      vision_used: false,
      vision_fallback: true,
      summary: 'Photo attached (Sarvam Vision fallback used).',
      extracted_ids: [],
      hazards: [],
      vision_error: err.message
    };
  }
}

/**
 * Direct natural-language chat completion using configured Sarvam LLM (no JSON wrapper).
 */
async function callSarvamChatText(messages, { temperature = 0.4, maxTokens = 900 } = {}) {
  const cfg = getConfig();
  const response = await fetch(`${cfg.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'api-subscription-key': cfg.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: cfg.llmModel,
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
  const content = String(data?.choices?.[0]?.message?.content || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  if (!content) {
    throw new Error('Sarvam LLM returned an empty message.');
  }

  return {
    text: content,
    model: cfg.llmModel,
    usage: data?.usage || null
  };
}

/**
 * Low-token LLM call using sarvam-m / sarvam-105b-conversations expecting JSON.
 */
async function callSarvamLLM(messages, { temperature = 0.2, maxTokens = 1500 } = {}) {
  const cfg = getConfig();
  const response = await fetch(`${cfg.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'api-subscription-key': cfg.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: cfg.llmModel,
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
  return {
    parsed: extractJsonObject(content),
    usage: data?.usage || null
  };
}

/**
 * Create a reusable cloned voice persona via Sarvam Instant Voice Cloning (POST /voices/create).
 */
async function createClonedVoice({
  buffer,
  filename = 'reference.wav',
  mimeType = 'audio/wav',
  name = 'SankatSaathiPersona',
  language = 'hi-IN',
  removeBackgroundNoise = true
}) {
  if (!isApiKeyConfigured()) {
    const err = new Error('SARVAM_API_KEY is not configured in .env.');
    err.statusCode = 503;
    throw err;
  }
  const cfg = getConfig();
  const formData = new FormData();
  formData.append('file', new Blob([buffer], { type: mimeType }), filename);
  formData.append('name', String(name).trim().slice(0, 64));
  formData.append('language', language || 'hi-IN');
  formData.append('remove_background_noise', removeBackgroundNoise ? 'true' : 'false');

  const response = await fetch(`${cfg.baseUrl}/voices/create`, {
    method: 'POST',
    headers: { 'api-subscription-key': cfg.apiKey },
    body: formData
  });

  if (!response.ok) {
    const detail = await parseErrorBody(response);
    const err = new Error(`Sarvam Voice Create failed (${response.status}): ${detail}`);
    err.statusCode = response.status === 400 ? 400 : 502;
    throw err;
  }

  const data = await response.json();
  const payload = data.data || data;
  return {
    voice_id: payload.voice_id || payload.id || null,
    reference_text: payload.reference_text || null,
    raw: data
  };
}

/**
 * Synthesize speech using a saved Sarvam cloned voice_id (POST /voices/clone).
 */
async function callSarvamVoiceClone({ text, languageCode = 'hi-IN', voiceId = null }) {
  const cfg = getConfig();
  const resolvedVoiceId = (voiceId || cfg.customVoiceId || '').trim();
  if (!text || !resolvedVoiceId || !isApiKeyConfigured()) {
    return { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true };
  }

  try {
    const formData = new FormData();
    formData.append('voice_id', resolvedVoiceId);
    formData.append('text', String(text).slice(0, 980));
    if (languageCode) formData.append('language_code', languageCode);

    const response = await fetch(`${cfg.baseUrl}/voices/clone`, {
      method: 'POST',
      headers: {
        'api-subscription-key': cfg.apiKey
      },
      body: formData
    });

    if (!response.ok) {
      const detail = await parseErrorBody(response);
      console.warn(`[Sarvam Voice Clone Warning] ${response.status}: ${detail}`);
      return { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true, tts_error: detail };
    }

    const data = await response.json();
    const payload = data.data || data;
    const audioBase64 = Array.isArray(payload.audios)
      ? payload.audios[0]
      : payload.audio || payload.audio_base64 || null;
    return {
      audio_base64: audioBase64,
      audio_mime: 'audio/wav',
      tts_fallback: !audioBase64,
      voice_id: resolvedVoiceId
    };
  } catch (err) {
    console.warn(`[Sarvam Voice Clone Warning] ${err.message}`);
    return { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true, tts_error: err.message };
  }
}

/**
 * Regional spoken confirmation via Sarvam Bulbul (or cloned voice when enabled).
 */
async function callSarvamTTS(text, languageCode, supportedLanguages = [], options = {}) {
  if (!text || !isApiKeyConfigured()) {
    return { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true };
  }

  const cfg = getConfig();
  const useClone = options.useCustomVoice ?? process.env.SARVAM_TTS_USE_CLONE === 'true';
  if (useClone && cfg.customVoiceId) {
    const cloned = await callSarvamVoiceClone({ text, languageCode, voiceId: cfg.customVoiceId });
    if (!cloned.tts_fallback && cloned.audio_base64) return cloned;
  }

  const speaker =
    options.speakerOverride ||
    supportedLanguages.find((l) => l.code === languageCode)?.tts_speaker ||
    cfg.ttsSpeaker;

  try {
    const response = await fetch(`${cfg.baseUrl}/text-to-speech`, {
      method: 'POST',
      headers: {
        'api-subscription-key': cfg.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        inputs: [text.slice(0, 480)],
        target_language_code: languageCode,
        speaker,
        model: cfg.ttsModel,
        enable_preprocessing: true
      })
    });

    if (!response.ok) {
      const detail = await parseErrorBody(response);
      console.warn(`[Sarvam TTS Warning] ${response.status}: ${detail}`);
      return { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true, tts_error: detail };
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
    return { audio_base64: null, audio_mime: 'audio/wav', tts_fallback: true, tts_error: err.message };
  }
}

module.exports = {
  getConfig,
  isApiKeyConfigured,
  extractJsonObject,
  callSarvamSTT,
  callSarvamVision,
  callSarvamChatText,
  callSarvamLLM,
  callSarvamTTS,
  createClonedVoice,
  callSarvamVoiceClone
};
