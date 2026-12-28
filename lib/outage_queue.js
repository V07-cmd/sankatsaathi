'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PENDING_VOICE_DIR = path.join(__dirname, '..', 'storage', 'pending_voice');

function savePendingVoiceNote(file, meta = {}) {
  fs.mkdirSync(PENDING_VOICE_DIR, { recursive: true });
  const ext = String(file.originalname || 'voice.webm').split('.').pop().replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'webm';
  const id = crypto.randomUUID();
  const filename = `${id}.${ext}`;
  const fullPath = path.join(PENDING_VOICE_DIR, filename);
  const tmpPath = `${fullPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, file.buffer);
  fs.renameSync(tmpPath, fullPath);

  return {
    id,
    storage_path: filename,
    mime_type: String(file.mimetype || 'audio/webm').split(';')[0].trim().toLowerCase(),
    size_bytes: file.buffer.length,
    status: 'pending_transcription',
    language_code: meta.language_code || 'en-IN',
    location_label: meta.location_label || '',
    user_id: meta.user_id || null,
    case_id: meta.case_id || null,
    outage_reason: meta.outage_reason || 'ai_unavailable',
    created_at: new Date().toISOString()
  };
}

function readPendingVoiceNote(storagePath) {
  const safeName = path.basename(String(storagePath || ''));
  if (!safeName || safeName !== storagePath) return null;
  const fullPath = path.join(PENDING_VOICE_DIR, safeName);
  if (!fs.existsSync(fullPath)) return null;
  return fs.readFileSync(fullPath);
}

module.exports = {
  PENDING_VOICE_DIR,
  savePendingVoiceNote,
  readPendingVoiceNote
};
