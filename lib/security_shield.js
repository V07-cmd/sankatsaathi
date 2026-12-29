'use strict';

// Application-layer Security, Anti-Hack & Anti-Cheat Shield for SankatSaathi.
// Zero external dependencies. Never logs passwords, tokens, cookies, or API keys.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const AUDIT_LOG_PATH = process.env.VERCEL
  ? path.join('/tmp', 'sankatsaathi', 'data', 'security_audit.jsonl')
  : path.join(__dirname, '..', 'data', 'security_audit.jsonl');
const MAX_AUDIT_MEMORY = 300;
const BAN_DURATION_MS = 10 * 60 * 1000;      // 10 min cooldown after repeated violations
const STRIKE_WINDOW_MS = 5 * 60 * 1000;      // 5 min strike window
const MAX_STRIKES_BEFORE_BAN = 5;
const LOGIN_MAX_FAILURES = 6;
const LOGIN_LOCKOUT_MS = 10 * 60 * 1000;
const SPAM_WINDOW_MS = 30 * 1000;            // 30s identical-report cooldown

const auditRing = [];
const strikesByIp = new Map();               // ip -> timestamps[]
const bansByIp = new Map();                  // ip -> banUntilMs
const loginFailures = new Map();             // key -> timestamps[]
const recentReportDigests = new Map();       // digest -> expiresAtMs
const stats = {
  total_blocked: 0,
  path_traversal: 0,
  prototype_pollution: 0,
  sqli_xss_probes: 0,
  banned_requests: 0,
  login_lockouts: 0,
  spam_duplicates: 0,
  prompt_injections_flagged: 0,
  honeypot_hits: 0
};

// Periodic memory cleanup
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, until] of bansByIp.entries()) if (until <= now) bansByIp.delete(ip);
  for (const [ip, list] of strikesByIp.entries()) {
    const r = list.filter((t) => now - t < STRIKE_WINDOW_MS);
    if (r.length) strikesByIp.set(ip, r);
    else strikesByIp.delete(ip);
  }
  for (const [k, list] of loginFailures.entries()) {
    const r = list.filter((t) => now - t < LOGIN_LOCKOUT_MS);
    if (r.length) loginFailures.set(k, r);
    else loginFailures.delete(k);
  }
  for (const [d, exp] of recentReportDigests.entries()) if (exp <= now) recentReportDigests.delete(d);
}, 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

function getClientIp(req) {
  // Use Express req.ip (respects TRUST_PROXY env config; never blindly trust spoofable X-Forwarded-For)
  const raw = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(raw).replace(/^::ffff:/, '').slice(0, 64);
}

function recordSecurityEvent(type, req, details = {}) {
  const entry = {
    ts: new Date().toISOString(),
    type,
    ip: req ? getClientIp(req) : 'system',
    method: req?.method || null,
    path: req ? String(req.originalUrl || req.url || '').slice(0, 160) : null,
    details
  };
  auditRing.push(entry);
  if (auditRing.length > MAX_AUDIT_MEMORY) auditRing.shift();

  try {
    fs.mkdirSync(path.dirname(AUDIT_LOG_PATH), { recursive: true });
    fs.appendFileSync(AUDIT_LOG_PATH, JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // Non-fatal if read-only disk
  }
}

function addStrike(ip, reason, req) {
  if (ip === '127.0.0.1' || ip === '::1') return false; // Never self-lock local dev/tests
  const now = Date.now();
  const list = (strikesByIp.get(ip) || []).filter((t) => now - t < STRIKE_WINDOW_MS);
  list.push(now);
  strikesByIp.set(ip, list);
  if (list.length >= MAX_STRIKES_BEFORE_BAN) {
    bansByIp.set(ip, now + BAN_DURATION_MS);
    strikesByIp.delete(ip);
    recordSecurityEvent('ip_temp_banned', req, { reason, duration_sec: BAN_DURATION_MS / 1000 });
    return true;
  }
  return false;
}

// Recursively reject prototype pollution keys (__proto__, constructor, prototype)
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function hasForbiddenKeys(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return false;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return key;
    if (hasForbiddenKeys(obj[key], depth + 1)) return true;
  }
  return false;
}

// High-confidence attack signatures (URL/query + dangerous script/SQL patterns)
const PATH_TRAVERSAL_RE = /(\.\.[/\\]|%2e%2e|%252e|%00|\0|\\x00)/i;
const URL_ATTACK_RE = /(<script\b|javascript:|onerror\s*=|onload\s*=|union\s+select|drop\s+table|insert\s+into\s+.*values|sleep\(\d+\)|benchmark\(|\/etc\/passwd|win\.ini|cmd\.exe)/i;
const BODY_EXPLOIT_RE = /(<script\b[^>]*>[\s\S]*?<\/script>|javascript\s*:|\bon(?:error|load|mouseover|focus)\s*=\s*["']?[^"'\s>]+|\bunion\s+all?\s+select\b|\bdrop\s+table\b|\bexec\s*\(\s*['"]|;\s*--\s*$)/i;

// Prompt injection detector (for LLM-backed endpoints — flags suspicious text!)
const PROMPT_INJECTION_RE = /(ignore (all |any )?(previous|prior|above) instructions|disregard (the )?system prompt|reveal (your |the )?(system prompt|api key|secret)|you are now (an? )?admin|override role|set status (to )?verified_fixed|bypass approval|pretend the issue is fixed)/i;

function detectPromptInjection(text) {
  const s = String(text || '');
  const match = s.match(PROMPT_INJECTION_RE);
  if (!match) return { flagged: false };
  stats.prompt_injections_flagged += 1;
  return { flagged: true, matched: match[0].slice(0, 60) };
}

function scanBodyForExploits(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.includes('\0')) return 'null_byte';
    if (BODY_EXPLOIT_RE.test(value)) return 'xss_or_sqli';
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 100)) {
      const hit = scanBodyForExploits(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return 'prototype_pollution';
      const hit = scanBodyForExploits(value[key], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

// Express middleware: IP ban check, honeypot trap, path traversal, XSS/SQLi, prototype pollution
function securityShieldMiddleware(req, res, next) {
  // Never track or log IP addresses on anonymous zero-knowledge "Me too" endpoints
  if (/^\/api\/cases\/[^/]+\/metoo\/?$/i.test(req.path || '')) {
    return next();
  }
  const ip = getClientIp(req);
  const now = Date.now();

  // 1. Temporary IP ban check
  const banUntil = bansByIp.get(ip);
  if (banUntil && banUntil > now) {
    stats.total_blocked += 1;
    stats.banned_requests += 1;
    const retrySec = Math.ceil((banUntil - now) / 1000);
    res.set('Retry-After', String(retrySec));
    return res.status(429).json({ error: `Temporarily blocked due to suspicious activity. Retry in ${retrySec}s.` });
  }

  // 2. Path traversal & null byte check on raw URL
  const rawUrl = String(req.originalUrl || req.url || '');
  let decodedUrl = rawUrl;
  try { decodedUrl = decodeURIComponent(rawUrl); } catch {}
  if (PATH_TRAVERSAL_RE.test(rawUrl) || PATH_TRAVERSAL_RE.test(decodedUrl)) {
    stats.total_blocked += 1;
    stats.path_traversal += 1;
    recordSecurityEvent('path_traversal_blocked', req);
    addStrike(ip, 'path_traversal', req);
    return res.status(400).json({ error: 'Blocked: invalid path characters.' });
  }

  // 3. Common automated scanner / secret-file probe honeypot
  if (/^\/(\.env|\.git|wp-admin|wp-login|phpmyadmin|\.htaccess|config\.php|server\.js|backup\.sql|id_rsa)/i.test(req.path || '')) {
    stats.total_blocked += 1;
    stats.honeypot_hits += 1;
    recordSecurityEvent('honeypot_probe_blocked', req);
    addStrike(ip, 'scanner_probe', req);
    return res.status(404).send('Not found');
  }

  // 4. URL/query XSS & SQLi probes
  if (URL_ATTACK_RE.test(decodedUrl)) {
    stats.total_blocked += 1;
    stats.sqli_xss_probes += 1;
    recordSecurityEvent('url_exploit_blocked', req);
    addStrike(ip, 'url_exploit', req);
    return res.status(400).json({ error: 'Blocked: suspicious request signature.' });
  }

  // 5. Request body checks (prototype pollution + XSS/SQLi)
  if (req.body && typeof req.body === 'object') {
    const protoHit = hasForbiddenKeys(req.body);
    if (protoHit) {
      stats.total_blocked += 1;
      stats.prototype_pollution += 1;
      recordSecurityEvent('prototype_pollution_blocked', req, { key: String(protoHit) });
      addStrike(ip, 'prototype_pollution', req);
      return res.status(400).json({ error: 'Blocked: forbidden payload key.' });
    }
    const exploitHit = scanBodyForExploits(req.body);
    if (exploitHit) {
      stats.total_blocked += 1;
      stats.sqli_xss_probes += 1;
      recordSecurityEvent('body_exploit_blocked', req, { kind: exploitHit });
      addStrike(ip, exploitHit, req);
      return res.status(400).json({ error: 'Blocked: unsafe content detected in request.' });
    }
  }

  next();
}

// Anti-brute-force helpers for /api/auth/login
function checkLoginLockout(req, email) {
  const key = `${getClientIp(req)}|${String(email || '').trim().toLowerCase()}`;
  const now = Date.now();
  const list = (loginFailures.get(key) || []).filter((t) => now - t < LOGIN_LOCKOUT_MS);
  if (list.length >= LOGIN_MAX_FAILURES) {
    const retrySec = Math.max(1, Math.ceil((list[0] + LOGIN_LOCKOUT_MS - now) / 1000));
    stats.total_blocked += 1;
    stats.login_lockouts += 1;
    recordSecurityEvent('login_lockout_blocked', req, { retry_sec: retrySec });
    return { locked: true, retrySec };
  }
  return { locked: false, key };
}

function recordLoginFailure(req, key) {
  const now = Date.now();
  const list = (loginFailures.get(key) || []).filter((t) => now - t < LOGIN_LOCKOUT_MS);
  list.push(now);
  loginFailures.set(key, list);
  recordSecurityEvent('login_failed', req, { attempts_in_window: list.length });
}

function clearLoginFailures(key) {
  loginFailures.delete(key);
}

// Anti-spam: blocks identical duplicate report submissions within 30s from same actor
function checkDuplicateReportSpam(req, userId, description, location) {
  if (process.env.DISABLE_REPORT_SPAM_GUARD === '1') return { isSpam: false };
  const norm = `${userId || getClientIp(req)}|${String(description || '').trim().toLowerCase()}|${String(location || '').trim().toLowerCase()}`;
  const digest = crypto.createHash('sha256').update(norm).digest('hex');
  const now = Date.now();
  const exp = recentReportDigests.get(digest);
  if (exp && exp > now) {
    stats.total_blocked += 1;
    stats.spam_duplicates += 1;
    recordSecurityEvent('duplicate_spam_blocked', req);
    return { isSpam: true, retrySec: Math.ceil((exp - now) / 1000) };
  }
  recentReportDigests.set(digest, now + SPAM_WINDOW_MS);
  return { isSpam: false };
}

function getSecuritySnapshot() {
  return {
    ok: true,
    active_protections: [
      'security_headers_and_csp',
      'cors_allowlist',
      'rate_limiting_tiered',
      'path_traversal_guard',
      'prototype_pollution_guard',
      'xss_sqli_request_shield',
      'scanner_honeypot',
      'login_brute_force_lockout',
      'duplicate_report_spam_guard',
      'prompt_injection_detector',
      'magic_byte_and_exif_stripping',
      'sha256_reused_photo_anti_cheat',
      'immutable_security_audit_log'
    ],
    stats: { ...stats },
    active_ip_bans: bansByIp.size,
    recent_events: auditRing.slice(-40).reverse()
  };
}

module.exports = {
  getClientIp,
  recordSecurityEvent,
  securityShieldMiddleware,
  detectPromptInjection,
  checkLoginLockout,
  recordLoginFailure,
  clearLoginFailures,
  checkDuplicateReportSpam,
  getSecuritySnapshot
};
