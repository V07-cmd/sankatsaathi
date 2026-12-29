'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const clock = require('./clock');

const SINGLE_EMAIL_RE = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;

function getOutboxPath() {
  const override = process.env.EMAIL_OUTBOX_PATH || process.env.OUTBOX_PATH;
  if (override) return path.resolve(override);
  return process.env.VERCEL
    ? path.join('/tmp', 'sankatsaathi', 'data', 'email_outbox.json')
    : path.join(__dirname, '..', 'data', 'email_outbox.json');
}

function getIdempotencyIndexPath() {
  return `${getOutboxPath()}.keys.json`;
}

function getAllowlist() {
  return new Set(
    String(process.env.TEST_EMAIL_ALLOWLIST || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function readJsonSafeArray(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`Corrupted JSON array in ${path.basename(filePath)}.`);
  return parsed;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function readOutbox() {
  return readJsonSafeArray(getOutboxPath());
}

function stripHeaderControls(value) {
  return String(value || '').replace(/[\r\n\0]+/g, ' ').trim();
}

// Crash-safe idempotent test email outbox:
// - Keeps a persistent idempotency key index (never evicted by the 500-message display cap!).
// - Strictly validates single email address & rejects CRLF header controls.
// - Never sends real emails to government offices or unverified recipients.
function queueTestEmail({ caseId = null, recipient, subject, body, idempotencyKey = null }) {
  const rawRecipient = String(recipient || '');
  const hasHeaderCtrl = /[\r\n\0]/.test(rawRecipient);
  const cleanRecipient = stripHeaderControls(rawRecipient).toLowerCase();
  const isValidSingleEmail = !hasHeaderCtrl && cleanRecipient.length <= 254 && SINGLE_EMAIL_RE.test(cleanRecipient);
  const domain = isValidSingleEmail ? cleanRecipient.split('@')[1] : '';
  const allowlist = getAllowlist();
  const isAllowed = isValidSingleEmail && (allowlist.has(cleanRecipient) || domain === 'example.com' || domain.endsWith('.test'));

  const key = idempotencyKey
    ? String(idempotencyKey).trim()
    : crypto.createHash('sha256').update(`${caseId || ''}|${cleanRecipient}|${subject || ''}`).digest('hex');

  const keyIndex = readJsonSafeArray(getIdempotencyIndexPath());
  const items = readOutbox();
  if (keyIndex.includes(key)) {
    const existing = items.find((i) => i.idempotency_key === key);
    return existing ? { ...existing, duplicate_prevented: true } : { idempotency_key: key, case_id: caseId, status: 'queued_test', duplicate_prevented: true };
  }

  const record = {
    id: crypto.randomUUID(),
    idempotency_key: key,
    case_id: caseId,
    recipient: cleanRecipient,
    subject: stripHeaderControls(subject).slice(0, 200),
    body: String(body || '').slice(0, 4000),
    status: isAllowed ? 'queued_test' : 'blocked_unverified_recipient',
    duplicate_prevented: false,
    test_mode: true,
    created_at: clock.nowIso()
  };

  keyIndex.push(key);
  items.push(record);
  atomicWriteJson(getIdempotencyIndexPath(), keyIndex);
  atomicWriteJson(getOutboxPath(), items.slice(-500));
  return record;
}

module.exports = { getOutboxPath, readOutbox, queueTestEmail, getAllowlist };
