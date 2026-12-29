'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const clock = require('./clock');

const ALLOWED_AUDIO_EXTS = new Set(['webm', 'wav', 'mp3', 'ogg', 'opus', 'm4a', 'aac', 'flac']);
const MIME_TO_AUDIO_EXT = Object.freeze({
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac'
});
const SAFE_VOICE_NAME_RE = /^[0-9a-f-]{36}\.(webm|wav|mp3|ogg|opus|m4a|aac|flac)$/i;
const MAX_VOICE_BYTES = 15 * 1024 * 1024;

function getPendingVoiceDir() {
  if (process.env.PENDING_VOICE_DIR) return path.resolve(process.env.PENDING_VOICE_DIR);
  return process.env.VERCEL
    ? path.join('/tmp', 'sankatsaathi', 'storage', 'pending_voice')
    : path.join(__dirname, '..', 'storage', 'pending_voice');
}

function savePendingVoiceNote(file, meta = {}) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    const err = new Error('Empty or invalid voice note buffer.');
    err.statusCode = 400;
    throw err;
  }
  if (file.buffer.length > MAX_VOICE_BYTES) {
    const err = new Error('Voice note exceeds 15 MB limit.');
    err.statusCode = 413;
    throw err;
  }
  const baseMime = String(file.mimetype || 'audio/webm').split(';')[0].trim().toLowerCase();
  const rawExt = String(file.originalname || '').split('.').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
  const ext = MIME_TO_AUDIO_EXT[baseMime] || (ALLOWED_AUDIO_EXTS.has(rawExt) ? rawExt : 'webm');

  const dir = getPendingVoiceDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = crypto.randomUUID();
  const filename = `${id}.${ext}`;
  const fullPath = path.join(dir, filename);
  const tmpPath = `${fullPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, file.buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, fullPath);
  } catch (err) {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }

  return {
    id,
    storage_path: filename,
    mime_type: MIME_TO_AUDIO_EXT[baseMime] ? baseMime : `audio/${ext}`,
    size_bytes: file.buffer.length,
    status: 'pending_transcription',
    language_code: String(meta.language_code || 'en-IN').slice(0, 16),
    location_label: String(meta.location_label || '').slice(0, 240),
    user_id: meta.user_id || null,
    case_id: meta.case_id || null,
    outage_reason: String(meta.outage_reason || 'ai_unavailable').slice(0, 80),
    created_at: clock.nowIso()
  };
}

function readPendingVoiceNote(storagePath) {
  if (!SAFE_VOICE_NAME_RE.test(String(storagePath || ''))) return null;
  const dir = path.resolve(getPendingVoiceDir());
  const fullPath = path.resolve(dir, storagePath);
  if (!fullPath.startsWith(dir + path.sep)) return null;
  try {
    const st = fs.lstatSync(fullPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return fs.readFileSync(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

module.exports = {
  getPendingVoiceDir,
  savePendingVoiceNote,
  readPendingVoiceNote
};
