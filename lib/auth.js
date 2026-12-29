'use strict';

const crypto = require('crypto');
const { loadStore, saveStore, isSupabaseConfigured, sanitizeProfile } = require('./db');

const SESSION_COOKIE_NAME = 'ss_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_PASSWORD_LEN = 256;
const MAX_EMAIL_LEN = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const VALID_ROLES = new Set(['citizen', 'officer', 'admin']);
const JWT_SHAPE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DUMMY_PASSWORD_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;

function hashPassword(password) {
  const raw = typeof password === 'string' ? password : String(password || '');
  if (raw.length > MAX_PASSWORD_LEN) {
    const err = new Error(`Password must be at most ${MAX_PASSWORD_LEN} characters long.`);
    err.statusCode = 400;
    throw err;
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(raw, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LEN) return false;
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      // Skip malformed percent-encoded cookies instead of crashing with URIError
    }
  }
  return out;
}

function extractTokens(req) {
  const tokens = [];
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer) tokens.push(bearer);
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieTok = cookies[SESSION_COOKIE_NAME];
  if (cookieTok && !tokens.includes(cookieTok)) tokens.push(cookieTok);
  return tokens;
}

function extractToken(req) {
  return extractTokens(req)[0] || null;
}

function shouldUseSecureCookie(req) {
  if (process.env.NODE_ENV === 'production') return true;
  if (req?.secure) return true;
  return String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
}

function setSessionCookie(res, token, req = null) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (shouldUseSecureCookie(req)) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res, req = null) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (shouldUseSecureCookie(req)) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

function createSession(store, userId) {
  const now = Date.now();
  store.sessions = store.sessions.filter((s) => new Date(s.expires_at).getTime() > now);
  // Keep at most 10 active sessions per user
  const userSessions = store.sessions.filter((s) => s.user_id === userId);
  if (userSessions.length >= 10) {
    const dropSet = new Set(userSessions.slice(0, userSessions.length - 9).map((s) => s.token_hash));
    store.sessions = store.sessions.filter((s) => !dropSet.has(s.token_hash));
  }
  const token = crypto.randomBytes(32).toString('hex');
  store.sessions.push({
    token_hash: hashToken(token),
    user_id: userId,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + SESSION_TTL_MS).toISOString()
  });
  return token;
}

function bootstrapAdminIfConfigured() {
  const email = String(process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || '');
  if (!email || !EMAIL_RE.test(email) || password.length < 8) return;
  const store = loadStore();
  if (store.profiles.some((p) => p.email === email)) return;
  store.profiles.push({
    id: crypto.randomUUID(),
    email,
    name: 'Administrator',
    role: 'admin',
    password_hash: hashPassword(password),
    provider: 'email',
    is_simulated: false,
    created_at: new Date().toISOString()
  });
  saveStore(store);
}

async function resolveSupabaseUser(token) {
  if (!isSupabaseConfigured() || !token || !JWT_SHAPE_RE.test(token)) return null;
  const anonKey = (process.env.SUPABASE_ANON_KEY || '').trim();
  // Never fall back to SUPABASE_SERVICE_ROLE_KEY for user-token verification
  if (!anonKey) return null;
  const url = `${process.env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`;
  try {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, apikey: anonKey },
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) return null;
    const sbUser = await resp.json();
    if (!sbUser?.id || sbUser.banned_until) return null;
    const sbEmail = String(sbUser.email || '').trim().toLowerCase();
    if (sbEmail && !sbUser.email_confirmed_at) return null;
    const store = loadStore();
    let profile = store.profiles.find((p) => p.id === sbUser.id)
      || (sbEmail ? store.profiles.find((p) => p.email === sbEmail) : null);
    if (!profile) {
      profile = {
        id: sbUser.id,
        email: sbEmail,
        name: sbUser.user_metadata?.name || (sbEmail || 'user').split('@')[0],
        role: 'citizen', // Always default to citizen unless elevated by admin
        provider: sbUser.app_metadata?.provider || 'supabase',
        is_simulated: false,
        created_at: new Date().toISOString()
      };
      store.profiles.push(profile);
      saveStore(store);
    }
    return profile;
  } catch {
    return null;
  }
}

async function resolveUserFromRequest(req) {
  const token = extractToken(req);
  if (!token) return null;
  const store = loadStore();
  const tokenHash = hashToken(token);
  const now = Date.now();
  const session = store.sessions.find((s) => s.token_hash === tokenHash && new Date(s.expires_at).getTime() > now);
  if (session) {
    const profile = store.profiles.find((p) => p.id === session.user_id);
    if (profile) return profile;
  }
  return resolveSupabaseUser(token);
}

async function optionalAuth(req, _res, next) {
  try {
    req.user = await resolveUserFromRequest(req);
    next();
  } catch (err) {
    next(err);
  }
}

async function requireAuth(req, res, next) {
  try {
    const user = await resolveUserFromRequest(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Please sign in first.' });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

function requireRole(...allowedRoles) {
  return async (req, res, next) => {
    try {
      const user = req.user || (await resolveUserFromRequest(req));
      if (!user) {
        return res.status(401).json({ error: 'Authentication required. Please sign in first.' });
      }
      if (!allowedRoles.includes(user.role)) {
        return res.status(403).json({
          error: `Forbidden. Requires role: ${allowedRoles.join(' or ')}.`
        });
      }
      req.user = user;
      next();
    } catch (err) {
      next(err);
    }
  };
}

function registerLocalUser({ email, password, name }) {
  if (typeof email !== 'string' || typeof password !== 'string') {
    const err = new Error('Email and password must be strings.');
    err.statusCode = 400;
    throw err;
  }
  const cleanEmail = email.trim().toLowerCase();
  const cleanName = (typeof name === 'string' ? name.trim() : '').slice(0, 80) || cleanEmail.split('@')[0];
  if (!cleanEmail || cleanEmail.length > MAX_EMAIL_LEN || !EMAIL_RE.test(cleanEmail)) {
    const err = new Error('Please provide a valid email address.');
    err.statusCode = 400;
    throw err;
  }
  if (password.length < 8 || password.length > MAX_PASSWORD_LEN) {
    const err = new Error(`Password must be between 8 and ${MAX_PASSWORD_LEN} characters long.`);
    err.statusCode = 400;
    throw err;
  }
  const store = loadStore();
  if (store.profiles.some((p) => p.email === cleanEmail)) {
    const err = new Error('An account with this email already exists.');
    err.statusCode = 409;
    throw err;
  }
  // Security rule: users can NEVER set their own role on registration.
  const profile = {
    id: crypto.randomUUID(),
    email: cleanEmail,
    name: cleanName,
    role: 'citizen',
    password_hash: hashPassword(password),
    provider: 'email',
    is_simulated: false,
    created_at: new Date().toISOString()
  };
  store.profiles.push(profile);
  const token = createSession(store, profile.id);
  saveStore(store);
  return { user: sanitizeProfile(profile), token };
}

function loginLocalUser({ email, password }) {
  if (typeof email !== 'string' || typeof password !== 'string' || email.length > MAX_EMAIL_LEN || password.length > MAX_PASSWORD_LEN) {
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }
  const cleanEmail = email.trim().toLowerCase();
  const store = loadStore();
  const profile = store.profiles.find((p) => p.email === cleanEmail);
  // Constant-work dummy verify mitigates timing-based email enumeration
  const hashToCheck = profile?.password_hash || DUMMY_PASSWORD_HASH;
  const ok = verifyPassword(password, hashToCheck);
  if (!profile || !profile.password_hash || !ok) {
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }
  const token = createSession(store, profile.id);
  saveStore(store);
  return { user: sanitizeProfile(profile), token };
}

function logoutSession(req) {
  const tokens = extractTokens(req);
  if (!tokens.length) return;
  const dropHashes = new Set(tokens.map(hashToken));
  const store = loadStore();
  const before = store.sessions.length;
  store.sessions = store.sessions.filter((s) => !dropHashes.has(s.token_hash));
  if (store.sessions.length !== before) saveStore(store);
}

function updateUserRole(targetUserId, newRole) {
  if (typeof newRole !== 'string') {
    const err = new Error('Role must be one of: citizen, officer, admin.');
    err.statusCode = 400;
    throw err;
  }
  const role = newRole.trim().toLowerCase();
  if (!VALID_ROLES.has(role)) {
    const err = new Error('Role must be one of: citizen, officer, admin.');
    err.statusCode = 400;
    throw err;
  }
  const store = loadStore();
  const target = store.profiles.find((p) => p.id === targetUserId);
  if (!target) {
    const err = new Error('User not found.');
    err.statusCode = 404;
    throw err;
  }
  if (target.role === 'admin' && role !== 'admin') {
    const adminCount = store.profiles.filter((p) => p.role === 'admin').length;
    if (adminCount <= 1) {
      const err = new Error('Cannot demote the last remaining administrator.');
      err.statusCode = 409;
      throw err;
    }
  }
  target.role = role;
  saveStore(store);
  return sanitizeProfile(target);
}

module.exports = {
  SESSION_COOKIE_NAME,
  VALID_ROLES,
  hashPassword,
  verifyPassword,
  extractToken,
  setSessionCookie,
  clearSessionCookie,
  bootstrapAdminIfConfigured,
  optionalAuth,
  requireAuth,
  requireRole,
  registerLocalUser,
  loginLocalUser,
  logoutSession,
  updateUserRole
};
