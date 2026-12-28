'use strict';

const crypto = require('crypto');
const { loadStore, saveStore, isSupabaseConfigured, sanitizeProfile } = require('./db');

const SESSION_COOKIE_NAME = 'ss_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const VALID_ROLES = new Set(['citizen', 'officer', 'admin']);

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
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
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    if (key) out[key] = val;
  }
  return out;
}

function extractToken(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

function setSessionCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production';
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isProd) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}

function createSession(store, userId) {
  const now = Date.now();
  store.sessions = store.sessions.filter((s) => new Date(s.expires_at).getTime() > now);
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
  if (!isSupabaseConfigured() || !token) return null;
  const url = `${process.env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`;
  const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  try {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, apikey: anonKey },
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) return null;
    const sbUser = await resp.json();
    if (!sbUser?.id) return null;
    const store = loadStore();
    let profile = store.profiles.find((p) => p.id === sbUser.id);
    if (!profile) {
      profile = {
        id: sbUser.id,
        email: String(sbUser.email || '').toLowerCase(),
        name: sbUser.user_metadata?.name || String(sbUser.email || 'user').split('@')[0],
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
  req.user = await resolveUserFromRequest(req);
  next();
}

async function requireAuth(req, res, next) {
  const user = await resolveUserFromRequest(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in first.' });
  }
  req.user = user;
  next();
}

function requireRole(...allowedRoles) {
  return async (req, res, next) => {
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
  };
}

function registerLocalUser({ email, password, name }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(name || '').trim().slice(0, 80) || cleanEmail.split('@')[0];
  if (!EMAIL_RE.test(cleanEmail)) {
    const err = new Error('Please provide a valid email address.');
    err.statusCode = 400;
    throw err;
  }
  if (typeof password !== 'string' || password.length < 8) {
    const err = new Error('Password must be at least 8 characters long.');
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
  const cleanEmail = String(email || '').trim().toLowerCase();
  const store = loadStore();
  const profile = store.profiles.find((p) => p.email === cleanEmail);
  if (!profile || !verifyPassword(password, profile.password_hash)) {
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }
  const token = createSession(store, profile.id);
  saveStore(store);
  return { user: sanitizeProfile(profile), token };
}

function logoutSession(req) {
  const token = extractToken(req);
  if (!token) return;
  const store = loadStore();
  const tokenHash = hashToken(token);
  store.sessions = store.sessions.filter((s) => s.token_hash !== tokenHash);
  saveStore(store);
}

function updateUserRole(targetUserId, newRole) {
  const role = String(newRole || '').trim().toLowerCase();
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
