'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const USERS_PATH = path.join(__dirname, '..', 'data', 'users.json');
const SESSION_COOKIE_NAME = 'ss_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days

// Generated fallback secret if SESSION_SECRET is unset (safe for local dev)
const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
let warnedSecret = false;

function getSessionSecret() {
  const configured = String(process.env.SESSION_SECRET || '').trim();
  if (configured && configured !== 'your_random_session_secret_here') {
    return configured;
  }
  if (!warnedSecret) {
    warnedSecret = true;
    console.warn('[Auth] SESSION_SECRET not set; using ephemeral in-memory secret for this run.');
  }
  return EPHEMERAL_SECRET;
}

function ensureUsersFile() {
  const dir = path.dirname(USERS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(USERS_PATH)) fs.writeFileSync(USERS_PATH, '[]\n', 'utf8');
}

function readUsers() {
  ensureUsersFile();
  try {
    const raw = fs.readFileSync(USERS_PATH, 'utf8').trim();
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeUsers(users) {
  ensureUsersFile();
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2) + '\n', 'utf8');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(String(password), salt, keyBuf.length);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function toPublicUser(user) {
  if (!user) return null;
  return {
    user_id: user.user_id,
    name: user.name,
    age: user.age,
    address: user.address,
    email: user.email,
    created_at: user.created_at
  };
}

function signSessionToken(userId) {
  const payload = Buffer.from(
    JSON.stringify({
      uid: userId,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC
    })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.uid || !parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed.uid;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = String(req?.headers?.cookie || '');
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

function setSessionCookie(res, userId) {
  const token = signSessionToken(userId);
  const secureFlag = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SEC}${secureFlag}`
  );
}

function clearSessionCookie(res) {
  const secureFlag = process.env.COOKIE_SECURE === 'true' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureFlag}`
  );
}

function getUserFromRequest(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  const uid = verifySessionToken(token);
  if (!uid) return null;
  const user = readUsers().find((u) => u.user_id === uid);
  return toPublicUser(user);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function registerUser({ name, age, address, email, password } = {}) {
  const cleanName = String(name || '').trim();
  const numericAge = Number(age);
  const cleanAddress = String(address || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const rawPassword = String(password || '');

  if (cleanName.length < 2 || cleanName.length > 80) {
    const err = new Error('Name must be between 2 and 80 characters.');
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(numericAge) || numericAge < 13 || numericAge > 120) {
    const err = new Error('Age must be a valid whole number between 13 and 120.');
    err.statusCode = 400;
    throw err;
  }
  if (cleanAddress.length < 3 || cleanAddress.length > 180) {
    const err = new Error('Please enter your locality, ward, or city (3–180 characters).');
    err.statusCode = 400;
    throw err;
  }
  if (!isValidEmail(cleanEmail)) {
    const err = new Error('Please enter a valid email address.');
    err.statusCode = 400;
    throw err;
  }
  if (rawPassword.length < 8) {
    const err = new Error('Password must be at least 8 characters long.');
    err.statusCode = 400;
    throw err;
  }

  const users = readUsers();
  if (users.some((u) => String(u.email || '').toLowerCase() === cleanEmail)) {
    const err = new Error('An account with this email already exists. Please sign in.');
    err.statusCode = 409;
    throw err;
  }

  const user = {
    user_id: `USR-${crypto.randomBytes(5).toString('hex').toUpperCase()}`,
    name: cleanName,
    age: numericAge,
    address: cleanAddress,
    email: cleanEmail,
    password_hash: hashPassword(rawPassword),
    created_at: new Date().toISOString()
  };

  users.push(user);
  writeUsers(users);
  return toPublicUser(user);
}

function loginUser({ email, password } = {}) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const rawPassword = String(password || '');
  if (!cleanEmail || !rawPassword) {
    const err = new Error('Email and password are required.');
    err.statusCode = 400;
    throw err;
  }

  const user = readUsers().find((u) => String(u.email || '').toLowerCase() === cleanEmail);
  if (!user || !verifyPassword(rawPassword, user.password_hash)) {
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }

  return toPublicUser(user);
}

module.exports = {
  USERS_PATH,
  SESSION_COOKIE_NAME,
  hashPassword,
  verifyPassword,
  registerUser,
  loginUser,
  getUserFromRequest,
  setSessionCookie,
  clearSessionCookie,
  parseCookies
};
