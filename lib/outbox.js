'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUTBOX_PATH = process.env.VERCEL
  ? path.join('/tmp', 'sankatsaathi', 'data', 'outbox.json')
  : path.join(__dirname, '..', 'data', 'outbox.json');

function ensureOutboxFile() {
  const dir = path.dirname(OUTBOX_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(OUTBOX_PATH)) fs.writeFileSync(OUTBOX_PATH, '[]\n', 'utf8');
}

function readOutbox() {
  ensureOutboxFile();
  try {
    const raw = fs.readFileSync(OUTBOX_PATH, 'utf8').trim();
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeOutbox(items) {
  ensureOutboxFile();
  fs.writeFileSync(OUTBOX_PATH, JSON.stringify(items, null, 2) + '\n', 'utf8');
}

function isSmtpConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

async function trySmtpSend({ to, subject, body }) {
  if (!isSmtpConfigured()) {
    return { sent: false, dispatch_mode: 'simulated' };
  }

  let nodemailer;
  try {
    // Optional dependency: if not installed, degrade cleanly to simulated outbox
    nodemailer = require('nodemailer');
  } catch {
    return {
      sent: false,
      dispatch_mode: 'simulated',
      note: 'SMTP env vars set, but optional package nodemailer is not installed.'
    };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    });

    const info = await transporter.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to,
      subject,
      text: body
    });

    return {
      sent: true,
      dispatch_mode: 'smtp',
      message_id: info.messageId || null
    };
  } catch (err) {
    return {
      sent: false,
      dispatch_mode: 'simulated_fallback',
      note: err.message
    };
  }
}

/**
 * Dispatch a notice/letter/RTI/public alert and persist it in data/outbox.json.
 */
async function dispatchNotice({
  ticket_id,
  department_id,
  asset_id = null,
  ward = null,
  stage = 1,
  type = 'notice',
  recipient_name = '',
  recipient_role = '',
  recipient_email = '',
  subject = '',
  body = ''
}) {
  const sendResult = recipient_email
    ? await trySmtpSend({ to: recipient_email, subject, body })
    : { sent: false, dispatch_mode: 'simulated' };

  const entry = {
    outbox_id: `OB-${Date.now()}-${crypto.randomInt(100, 999)}`,
    dispatched_at: new Date().toISOString(),
    ticket_id,
    department_id,
    asset_id,
    ward,
    stage: Number(stage) || 1,
    type, // 'notice' | 'escalation' | 'rti_application' | 'public_alert' | 'queued'
    recipient_name,
    recipient_role,
    recipient_email,
    subject,
    body,
    dispatch_mode: sendResult.dispatch_mode,
    smtp_message_id: sendResult.message_id || null,
    dispatch_note: sendResult.note || null
  };

  const outbox = readOutbox();
  outbox.push(entry);
  writeOutbox(outbox);
  return entry;
}

function listOutbox(filters = {}) {
  let list = readOutbox();

  if (filters.ticket_id) {
    const id = String(filters.ticket_id).trim().toLowerCase();
    list = list.filter((e) => String(e.ticket_id || '').toLowerCase() === id);
  }
  if (filters.department) {
    const dept = String(filters.department).trim().toLowerCase();
    list = list.filter((e) => String(e.department_id || '').toLowerCase() === dept);
  }
  if (filters.stage !== undefined && filters.stage !== '') {
    const st = Number(filters.stage);
    list = list.filter((e) => Number(e.stage) === st);
  }
  if (filters.type) {
    const t = String(filters.type).trim().toLowerCase();
    list = list.filter((e) => String(e.type || '').toLowerCase() === t);
  }

  return list.sort((a, b) => String(b.dispatched_at || '').localeCompare(String(a.dispatched_at || '')));
}

module.exports = {
  OUTBOX_PATH,
  isSmtpConfigured,
  readOutbox,
  dispatchNotice,
  listOutbox
};
