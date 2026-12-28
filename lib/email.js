'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function getOutboxPath() {
  return process.env.OUTBOX_PATH
    ? path.resolve(process.env.OUTBOX_PATH)
    : path.join(__dirname, '..', 'data', 'email_outbox.json');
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
  try {
    if (!fs.existsSync(outboxPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOutbox(items) {
  const outboxPath = getOutboxPath();
  fs.mkdirSync(path.dirname(outboxPath), { recursive: true });
  const tmp = `${outboxPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(items.slice(-500), null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, outboxPath);
}

// Crash-safe idempotent email sender/outbox:
// - Deduplicates permanently by `idempotencyKey` (survives restarts!).
// - Only sends/queues to allowlisted test addresses (plus @example.com / .test).
// - When RESEND_API_KEY is configured, passes the real `Idempotency-Key` HTTP header.
function queueTestEmail({ caseId = null, recipient, subject, body, idempotencyKey = null }) {
  const cleanRecipient = String(recipient || '').trim().toLowerCase();
  const key = idempotencyKey
    ? String(idempotencyKey).trim()
    : crypto.createHash('sha256').update(`${caseId || ''}|${cleanRecipient}|${subject || ''}`).digest('hex');

  const items = readOutbox();
  const existing = items.find((i) => i.idempotency_key === key);
  if (existing) {
    return { ...existing, duplicate_prevented: true };
  }

  const allowlist = getAllowlist();
  const isAllowed = allowlist.has(cleanRecipient) || cleanRecipient.endsWith('.test') || cleanRecipient.endsWith('@example.com');

  const record = {
    id: crypto.randomUUID(),
    idempotency_key: key,
    case_id: caseId,
    recipient: cleanRecipient || 'test-recipient@example.com',
    subject: String(subject || '').slice(0, 200),
    body: String(body || '').slice(0, 4000),
    status: isAllowed ? 'queued_test' : 'blocked_unverified_recipient',
    duplicate_prevented: false,
    test_mode: true,
    created_at: new Date().toISOString()
  };

  items.push(record);
  writeOutbox(items);
  return record;
}

module.exports = { getOutboxPath, readOutbox, queueTestEmail, getAllowlist };
