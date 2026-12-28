'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUTBOX_PATH = path.join(__dirname, '..', 'data', 'email_outbox.json');

function getAllowlist() {
  return new Set(
    String(process.env.TEST_EMAIL_ALLOWLIST || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function readOutbox() {
  try {
    if (!fs.existsSync(OUTBOX_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(OUTBOX_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOutbox(items) {
  fs.mkdirSync(path.dirname(OUTBOX_PATH), { recursive: true });
  const tmp = `${OUTBOX_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(items.slice(-200), null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, OUTBOX_PATH);
}

// Test-safe email queue: only queues/marks test emails for allowlisted addresses.
// Never sends real emails to unverified recipients or government offices.
function queueTestEmail({ caseId = null, recipient, subject, body }) {
  const cleanRecipient = String(recipient || '').trim().toLowerCase();
  const allowlist = getAllowlist();
  const isAllowed = allowlist.has(cleanRecipient) || cleanRecipient.endsWith('.test') || cleanRecipient.endsWith('@example.com');

  const record = {
    id: crypto.randomUUID(),
    case_id: caseId,
    recipient: cleanRecipient || 'test-recipient@example.com',
    subject: String(subject || '').slice(0, 200),
    body: String(body || '').slice(0, 4000),
    status: isAllowed ? 'queued_test' : 'blocked_unverified_recipient',
    test_mode: true,
    created_at: new Date().toISOString()
  };

  const items = readOutbox();
  items.push(record);
  writeOutbox(items);
  return record;
}

module.exports = { OUTBOX_PATH, readOutbox, queueTestEmail, getAllowlist };
