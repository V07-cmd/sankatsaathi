'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SINGLE_EMAIL_RE = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;

function getOutboxPath() {
  const override = process.env.EMAIL_OUTBOX_PATH || process.env.OUTBOX_PATH;
  return override ? path.resolve(override) : path.join(__dirname, '..', 'data', 'email_outbox.json');
}

function getAllowlist() {
  return new Set(
    String(process.env.TEST_EMAIL_ALLOWLIST || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function readOutbox() {
  const outboxPath = getOutboxPath();
  let raw;
  try {
    raw = fs.readFileSync(outboxPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Email outbox file is corrupted (expected JSON array).');
  }
  return parsed;
}

function writeOutbox(items) {
  const outboxPath = getOutboxPath();
  fs.mkdirSync(path.dirname(outboxPath), { recursive: true });
  const tmp = `${outboxPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, JSON.stringify(items.slice(-500), null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, outboxPath);
  } catch (err) {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function stripHeaderControls(value) {
  return String(value || '').replace(/[\r\n\0]+/g, ' ').trim();
}

// Test-safe email queue: strictly validates single email & rejects CRLF/header controls.
// Never sends real emails to unverified recipients or government offices.
function queueTestEmail({ caseId = null, recipient, subject, body, idempotencyKey = null }) {
  const rawRecipient = String(recipient || '');
  const hasHeaderCtrl = /[\r\n\0]/.test(rawRecipient);
  const cleanRecipient = stripHeaderControls(rawRecipient).toLowerCase();
  const isValidSingleEmail = !hasHeaderCtrl && cleanRecipient.length <= 254 && SINGLE_EMAIL_RE.test(cleanRecipient);
  const domain = isValidSingleEmail ? cleanRecipient.split('@')[1] : '';
  const allowlist = getAllowlist();
  const isAllowed = isValidSingleEmail && (allowlist.has(cleanRecipient) || domain === 'example.com' || domain.endsWith('.test'));

  const items = readOutbox();
  if (idempotencyKey) {
    const existing = items.find((i) => i.idempotency_key === idempotencyKey);
    if (existing) return { ...existing, deduplicated: true };
  }

  const record = {
    id: crypto.randomUUID(),
    idempotency_key: idempotencyKey || null,
    case_id: caseId,
    recipient: cleanRecipient,
    subject: stripHeaderControls(subject).slice(0, 200),
    body: String(body || '').slice(0, 4000),
    status: isAllowed ? 'queued_test' : 'blocked_unverified_recipient',
    test_mode: true,
    created_at: new Date().toISOString()
  };

  items.push(record);
  writeOutbox(items);
  return record;
}

module.exports = { getOutboxPath, OUTBOX_PATH: getOutboxPath(), readOutbox, queueTestEmail, getAllowlist };
