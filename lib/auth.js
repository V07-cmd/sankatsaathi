'use strict';

const crypto = require('crypto');
const clock = require('./clock');
const {
  loadStore,
  saveStore,
  isSupabaseAuthConfigured,
  isSupabaseConfigured,
  appendCaseEvent,
  sanitizeProfile
} = require('./db');
const {
  isUuid,
  supabaseSignInWithPassword,
  supabaseSignUpWithPassword,
  supabaseGetUser,
  supabaseAdminEnsureDemoUser,
  fetchProfileFromSupabase,
  syncProfileToSupabase,
  syncCaseToSupabase,
  syncReportToSupabase,
  syncReplyToSupabase,
  syncCaseEventToSupabase,
  fetchCasesForUserFromSupabase
} = require('./supabase_sync');

const SESSION_COOKIE_NAME = 'ss_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_PASSWORD_LEN = 256;
const MAX_EMAIL_LEN = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const VALID_ROLES = new Set(['citizen', 'officer', 'admin']);
const JWT_SHAPE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const DUMMY_PASSWORD_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(128)}`;

function isJudgeDemoEnabled() {
  return process.env.DISABLE_JUDGE_DEMO !== '1';
}

function getJudgeDemoConfig() {
  return {
    email: String(process.env.JUDGE_DEMO_EMAIL || 'judge.demo@example.com').trim().toLowerCase(),
    password: String(process.env.JUDGE_DEMO_PASSWORD || 'JudgeDemo!2026'),
    name: String(process.env.JUDGE_DEMO_NAME || 'Judge Demo Account').trim() || 'Judge Demo Account',
    role: 'citizen'
  };
}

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

// Seeds a least-privilege Judge / Test Demo citizen account + 3 future-dated demo cases
// (isolated strictly to the demo user's owner_id so other users and escalation sweeps stay untouched).
function seedJudgeDemoCasesForProfile(store, profile) {
  if (!profile?.id) return false;
  const alreadyHasCases = store.cases.some((c) => c.owner_id === profile.id);
  if (alreadyHasCases) return false;

  const nowMs = clock.nowDate().getTime();
  const created1 = new Date(nowMs - 4 * 3600 * 1000).toISOString();
  const created2 = new Date(nowMs - 14 * 3600 * 1000).toISOString();
  const created3 = new Date(nowMs - 2 * 3600 * 1000).toISOString();

  const demoSpecs = [
    {
      id: crypto.randomUUID(),
      ticket_code: 'SS-DEMO-1001',
      title: 'Sparking transformer and low-hanging live wire near Sector 18 Gate 3',
      category: 'Electrical Hazard',
      department: 'electricity',
      department_name: 'Electricity Board / DISCOM (Simulated)',
      urgency: 'high',
      status: 'filed',
      is_hazard: true,
      lat: 28.5706,
      lng: 77.3210,
      location_label: 'Sector 18 Market Lane, Gate 3, Noida',
      area_key: 'sector 18',
      sla_hours: 24,
      due_at: new Date(nowMs + 24 * 3600 * 1000).toISOString(),
      escalation_target: 'Chief Electrical Inspector / DISCOM Ombudsman (Simulated)',
      english_letter: 'Demo notice: Urgent sparking transformer and hanging wire reported at Sector 18 Gate 3.',
      regional_summary: 'सेक्टर 18 गेट 3 के पास चिंगारी और लटकते तार की शिकायत दर्ज की गई है।',
      description: 'Transformer near Gate 3 is sparking and a loose wire is hanging above parked scooters.',
      language_code: 'hi-IN',
      created_at: created1,
      reply: null
    },
    {
      id: crypto.randomUUID(),
      ticket_code: 'SS-DEMO-1002',
      title: 'Deep crater pothole and broken divider on VIP Road approach',
      category: 'Highway Pothole',
      department: 'pwd',
      department_name: 'PWD / NHAI (Simulated)',
      urgency: 'high',
      status: 'claimed_fixed',
      is_hazard: false,
      lat: 22.6025,
      lng: 88.4041,
      location_label: 'VIP Road Approach, Lake Town, Kolkata',
      area_key: 'vip road',
      sla_hours: 120,
      due_at: new Date(nowMs + 96 * 3600 * 1000).toISOString(),
      escalation_target: 'Superintending Engineer PWD / NHAI Grievance Cell (Simulated)',
      english_letter: 'Demo notice: Deep pothole near Lake Town footbridge posing skidding hazard.',
      regional_summary: 'ভিআইপি রোডে গভীর গর্ত ও ভাঙা ডিভাইডারের অভিযোগ।',
      description: 'Deep highway pothole near Lake Town footbridge causing two-wheelers to skid at night.',
      language_code: 'bn-IN',
      created_at: created2,
      reply: {
        reply_label: 'claimed_fixed',
        message: 'Simulated field crew patched the pothole. Pending resident photo verification.'
      }
    },
    {
      id: crypto.randomUUID(),
      ticket_code: 'SS-DEMO-1003',
      title: 'Overflowing roadside storm drain near Indiranagar 12th Main',
      category: 'Drain Overflow',
      department: 'municipal',
      department_name: 'Municipality / Civic Body (Simulated)',
      urgency: 'medium',
      status: 'drafted',
      is_hazard: false,
      lat: 12.9718,
      lng: 77.6412,
      location_label: '12th Main Road, Indiranagar, Bengaluru',
      area_key: 'indiranagar',
      sla_hours: 72,
      due_at: new Date(nowMs + 72 * 3600 * 1000).toISOString(),
      escalation_target: 'Municipal Commissioner / Zonal Grievance Cell (Simulated)',
      english_letter: 'Demo draft: Blocked storm drain overflowing onto pedestrian footpath.',
      regional_summary: 'ಇಂದಿರಾನಗರ 12ನೇ ಮುಖ್ಯ ರಸ್ತೆಯಲ್ಲಿ ಚರಂಡಿ ತುಂಬಿ ಹರಿಯುತ್ತಿದೆ.',
      description: 'Stormwater drain blocked with silt and overflowing onto 12th Main footpath.',
      language_code: 'kn-IN',
      created_at: created3,
      reply: null
    }
  ];

  const createdRecords = [];
  for (const spec of demoSpecs) {
    // Avoid colliding with existing ticket_code if store already had a custom one
    const codeExists = store.cases.some((c) => c.ticket_code === spec.ticket_code);
    const ticketCode = codeExists ? `${spec.ticket_code}-${crypto.randomInt(10, 99)}` : spec.ticket_code;
    const caseRow = {
      id: spec.id,
      ticket_code: ticketCode,
      owner_id: profile.id,
      title: spec.title,
      category: spec.category,
      department: spec.department,
      department_name: spec.department_name,
      urgency: spec.urgency,
      status: spec.status,
      is_hazard: spec.is_hazard,
      is_simulated: true,
      lat: spec.lat,
      lng: spec.lng,
      location_label: spec.location_label,
      area_key: spec.area_key,
      sla_hours: spec.sla_hours,
      due_at: spec.due_at,
      auto_escalated_at: null,
      escalation_target: spec.escalation_target,
      english_letter: spec.english_letter,
      regional_summary: spec.regional_summary,
      rule_version: '2.0.0',
      rule_source: 'routing_rules.json',
      ai_suggestion: null,
      code_decision: {
        department: spec.department,
        category: spec.category,
        sla_hours: spec.sla_hours,
        urgency: spec.urgency,
        is_hazard: spec.is_hazard,
        routing_source: 'judge_demo_seed',
        reason: 'Pre-loaded demo case for hackathon evaluation.'
      },
      created_at: spec.created_at,
      updated_at: spec.created_at
    };
    store.cases.push(caseRow);

    const report = {
      id: crypto.randomUUID(),
      case_id: caseRow.id,
      user_id: profile.id,
      description: spec.description,
      language_code: spec.language_code,
      photo_id: null,
      photo_path: null,
      photo_hash: null,
      is_reused_photo: false,
      created_at: spec.created_at
    };
    store.reports.push(report);

    const events = [];
    events.push(appendCaseEvent(store, {
      caseId: caseRow.id,
      actorId: profile.id,
      eventType: 'case_created',
      fromStatus: null,
      toStatus: 'drafted',
      details: { demo_seed: true, department: spec.department }
    }));

    let replyObj = null;
    if (spec.status !== 'drafted') {
      events.push(appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: profile.id,
        eventType: 'status_changed',
        fromStatus: 'drafted',
        toStatus: 'filed',
        details: { note: 'Demo complaint marked as filed.' }
      }));
    }
    if (spec.reply) {
      replyObj = {
        id: crypto.randomUUID(),
        case_id: caseRow.id,
        actor_id: null,
        reply_label: spec.reply.reply_label,
        injection_detected: false,
        analysis_source: 'demo_seed',
        message: spec.reply.message,
        is_simulated: true,
        approved_by: null,
        created_at: spec.created_at
      };
      store.department_replies.push(replyObj);
      events.push(appendCaseEvent(store, {
        caseId: caseRow.id,
        actorId: null,
        eventType: 'department_reply',
        fromStatus: 'filed',
        toStatus: spec.status,
        details: { reply_id: replyObj.id, reply_label: spec.reply.reply_label, is_simulated: true }
      }));
    }

    createdRecords.push({ caseRow, report, reply: replyObj, events });
  }
  return createdRecords;
}

function ensureJudgeDemoAccountLocal() {
  if (!isJudgeDemoEnabled()) return null;
  const demo = getJudgeDemoConfig();
  if (!EMAIL_RE.test(demo.email) || demo.password.length < 8) return null;
  const store = loadStore();
  let profile = store.profiles.find((p) => p.email === demo.email);
  let dirty = false;
  if (!profile) {
    profile = {
      id: crypto.randomUUID(),
      email: demo.email,
      name: demo.name,
      role: 'citizen',
      password_hash: hashPassword(demo.password),
      provider: 'demo',
      is_simulated: true,
      created_at: new Date().toISOString()
    };
    store.profiles.push(profile);
    dirty = true;
  }
  if (!store.cases.some((c) => c.owner_id === profile.id)) {
    seedJudgeDemoCasesForProfile(store, profile);
    dirty = true;
  }
  if (dirty) saveStore(store);
  return profile;
}

async function ensureJudgeDemoInSupabase() {
  if (!isJudgeDemoEnabled() || !isSupabaseConfigured()) return null;
  const demo = getJudgeDemoConfig();
  const ensured = await supabaseAdminEnsureDemoUser({
    email: demo.email,
    password: demo.password,
    name: demo.name
  });
  if (!ensured?.ok || !ensured.id) return null;

  const store = loadStore();
  let profile = store.profiles.find((p) => p.email === demo.email);
  if (!profile) {
    profile = {
      id: ensured.id,
      email: demo.email,
      name: ensured.profile?.name || demo.name,
      role: VALID_ROLES.has(ensured.profile?.role) ? ensured.profile.role : 'citizen',
      password_hash: hashPassword(demo.password),
      provider: 'supabase_demo',
      is_simulated: true,
      created_at: ensured.profile?.created_at || new Date().toISOString()
    };
    store.profiles.push(profile);
  } else if (profile.id !== ensured.id) {
    const oldId = profile.id;
    profile.id = ensured.id;
    profile.provider = 'supabase_demo';
    for (const c of store.cases) if (c.owner_id === oldId) c.owner_id = ensured.id;
    for (const r of store.reports) if (r.user_id === oldId) r.user_id = ensured.id;
    for (const s of store.sessions) if (s.user_id === oldId) s.user_id = ensured.id;
  }

  // Check if Supabase already has demo cases for this user before mirroring
  const remote = await fetchCasesForUserFromSupabase(profile, { limit: 10 });
  if (remote && remote.cases.length === 0) {
    let seeded = null;
    if (!store.cases.some((c) => c.owner_id === profile.id)) {
      seeded = seedJudgeDemoCasesForProfile(store, profile);
    } else {
      seeded = store.cases
        .filter((c) => c.owner_id === profile.id)
        .map((c) => ({
          caseRow: c,
          report: store.reports.find((r) => r.case_id === c.id) || null,
          reply: store.department_replies.find((rep) => rep.case_id === c.id) || null,
          events: store.case_events.filter((ev) => ev.case_id === c.id)
        }));
    }
    if (Array.isArray(seeded)) {
      for (const item of seeded) {
        await syncCaseToSupabase(item.caseRow);
        if (item.report) await syncReportToSupabase(item.report);
        if (item.reply) await syncReplyToSupabase(item.reply);
        for (const ev of item.events) await syncCaseEventToSupabase(ev);
      }
    }
  } else if (!store.cases.some((c) => c.owner_id === profile.id)) {
    seedJudgeDemoCasesForProfile(store, profile);
  }

  saveStore(store);
  return profile;
}

function upsertSupabaseProfileIntoStore(store, sbUser, sqlProfile = null, providerHint = 'supabase') {
  const sbEmail = String(sbUser?.email || sqlProfile?.email || '').trim().toLowerCase();
  const sbId = String(sbUser?.id || sqlProfile?.id || '').trim();
  const sqlRole = VALID_ROLES.has(sqlProfile?.role) ? sqlProfile.role : null;
  const displayName = (sqlProfile?.name || sbUser?.user_metadata?.name || (sbEmail || 'user').split('@')[0]).slice(0, 80);

  let profile = store.profiles.find((p) => p.id === sbId)
    || (sbEmail ? store.profiles.find((p) => p.email === sbEmail) : null);

  if (!profile) {
    profile = {
      id: sbId,
      email: sbEmail,
      name: displayName,
      role: sqlRole || 'citizen',
      provider: sbUser?.app_metadata?.provider || providerHint,
      is_simulated: false,
      created_at: sqlProfile?.created_at || sbUser?.created_at || new Date().toISOString()
    };
    store.profiles.push(profile);
  } else {
    if (isUuid(sbId) && profile.id !== sbId) {
      const oldId = profile.id;
      profile.id = sbId;
      for (const c of store.cases) if (c.owner_id === oldId) c.owner_id = sbId;
      for (const r of store.reports) if (r.user_id === oldId) r.user_id = sbId;
      for (const s of store.sessions) if (s.user_id === oldId) s.user_id = sbId;
    }
    if (sbEmail) profile.email = sbEmail;
    if (displayName && (!profile.name || sqlProfile?.name)) profile.name = displayName;
    if (sqlRole) profile.role = sqlRole;
    if (!profile.provider || profile.provider === 'email') {
      profile.provider = sbUser?.app_metadata?.provider || providerHint;
    }
  }
  return profile;
}

async function resolveSupabaseUser(token) {
  if (!isSupabaseAuthConfigured() || !token || !JWT_SHAPE_RE.test(token)) return null;
  const sbUser = await supabaseGetUser(token);
  if (!sbUser?.id || sbUser.banned_until) return null;
  const sbEmail = String(sbUser.email || '').trim().toLowerCase();
  if (sbEmail && !sbUser.email_confirmed_at) return null;

  let sqlProfile = null;
  if (isSupabaseConfigured()) {
    sqlProfile = await fetchProfileFromSupabase(sbUser.id, sbEmail);
  }

  const store = loadStore();
  const profile = upsertSupabaseProfileIntoStore(store, sbUser, sqlProfile, 'supabase');
  saveStore(store);

  if (isSupabaseConfigured() && !sqlProfile) {
    syncProfileToSupabase(profile).catch(() => {});
  }
  return profile;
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

function validateCredentials({ email, password, name }) {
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
  return { cleanEmail, cleanName };
}

function registerLocalUser({ email, password, name }) {
  const { cleanEmail, cleanName } = validateCredentials({ email, password, name });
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
  return { user: sanitizeProfile(profile), token, auth_provider: 'local' };
}

async function registerWithSupabaseOrLocal({ email, password, name }) {
  const { cleanEmail, cleanName } = validateCredentials({ email, password, name });
  if (!isSupabaseAuthConfigured()) {
    return registerLocalUser({ email: cleanEmail, password, name: cleanName });
  }

  const sbRes = await supabaseSignUpWithPassword(cleanEmail, password, cleanName);
  if (!sbRes.ok) {
    const msg = String(sbRes.error || '');
    const isDup = sbRes.status === 422 || /already\s+registered|already\s+exists/i.test(msg);
    const err = new Error(isDup ? 'An account with this email already exists.' : (msg || 'Signup failed.'));
    err.statusCode = isDup ? 409 : (sbRes.status >= 400 && sbRes.status < 500 ? sbRes.status : 502);
    throw err;
  }

  const store = loadStore();
  const profile = upsertSupabaseProfileIntoStore(store, sbRes.user, {
    id: sbRes.user.id,
    email: cleanEmail,
    name: cleanName,
    role: 'citizen',
    created_at: sbRes.user.created_at || new Date().toISOString()
  }, 'supabase');

  let token = null;
  if (!sbRes.requires_confirmation && sbRes.access_token) {
    token = createSession(store, profile.id);
  }
  saveStore(store);

  if (isSupabaseConfigured()) {
    await syncProfileToSupabase(profile);
  }

  return {
    user: sanitizeProfile(profile),
    token,
    requires_email_confirmation: Boolean(sbRes.requires_confirmation),
    message: sbRes.requires_confirmation
      ? 'Account created in Supabase! Please confirm your email address before signing in.'
      : null,
    auth_provider: 'supabase'
  };
}

function loginLocalUser({ email, password }) {
  if (typeof email !== 'string' || typeof password !== 'string' || email.length > MAX_EMAIL_LEN || password.length > MAX_PASSWORD_LEN) {
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }
  const cleanEmail = email.trim().toLowerCase();
  const demo = getJudgeDemoConfig();
  if (isJudgeDemoEnabled() && cleanEmail === demo.email) {
    ensureJudgeDemoAccountLocal();
  }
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
  return { user: sanitizeProfile(profile), token, auth_provider: profile.provider || 'local' };
}

async function loginWithSupabaseOrLocal({ email, password }) {
  if (typeof email !== 'string' || typeof password !== 'string' || email.length > MAX_EMAIL_LEN || password.length > MAX_PASSWORD_LEN) {
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }
  const cleanEmail = email.trim().toLowerCase();
  const demo = getJudgeDemoConfig();
  const isDemoAttempt = isJudgeDemoEnabled() && cleanEmail === demo.email && password === demo.password;
  if (isJudgeDemoEnabled() && cleanEmail === demo.email) {
    ensureJudgeDemoAccountLocal();
    if (isDemoAttempt && isSupabaseConfigured()) {
      await ensureJudgeDemoInSupabase().catch(() => null);
    }
  }

  if (!isSupabaseAuthConfigured()) {
    return loginLocalUser({ email: cleanEmail, password });
  }

  const sbRes = await supabaseSignInWithPassword(cleanEmail, password);
  if (sbRes.ok && sbRes.user?.id) {
    let sqlProfile = null;
    if (isSupabaseConfigured()) {
      sqlProfile = await fetchProfileFromSupabase(sbRes.user.id, cleanEmail);
    }
    const store = loadStore();
    const profile = upsertSupabaseProfileIntoStore(store, sbRes.user, sqlProfile, 'supabase');
    if (isDemoAttempt) profile.is_simulated = true;
    const token = createSession(store, profile.id);
    saveStore(store);

    if (isSupabaseConfigured() && !sqlProfile) {
      await syncProfileToSupabase(profile);
    }
    return { user: sanitizeProfile(profile), token, auth_provider: 'supabase' };
  }

  if (/not\s+confirmed/i.test(String(sbRes.error || ''))) {
    const err = new Error('Please confirm your email address in Supabase before signing in.');
    err.statusCode = 401;
    throw err;
  }

  // Fallback to local scrypt ONLY for accounts with local password hashes (e.g., BOOTSTRAP_ADMIN_EMAIL or offline demo)
  const store = loadStore();
  const localCandidate = store.profiles.find((p) => p.email === cleanEmail && p.password_hash);
  if (localCandidate && localCandidate.provider !== 'supabase' && verifyPassword(password, localCandidate.password_hash)) {
    const token = createSession(store, localCandidate.id);
    saveStore(store);
    return { user: sanitizeProfile(localCandidate), token, auth_provider: localCandidate.provider || 'local' };
  }

  const err = new Error('Invalid email or password.');
  err.statusCode = 401;
  throw err;
}

async function createSessionFromSupabaseToken(accessToken) {
  if (!isSupabaseAuthConfigured()) {
    const err = new Error('Supabase Auth is not configured on the server.');
    err.statusCode = 501;
    throw err;
  }
  const profile = await resolveSupabaseUser(accessToken);
  if (!profile) {
    const err = new Error('Invalid, expired, or unconfirmed Supabase session token.');
    err.statusCode = 401;
    throw err;
  }
  const store = loadStore();
  const token = createSession(store, profile.id);
  saveStore(store);
  return { user: sanitizeProfile(profile), token, auth_provider: 'supabase' };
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
  if (isSupabaseConfigured()) {
    syncProfileToSupabase(target).catch(() => {});
  }
  return sanitizeProfile(target);
}

module.exports = {
  SESSION_COOKIE_NAME,
  VALID_ROLES,
  isJudgeDemoEnabled,
  getJudgeDemoConfig,
  hashPassword,
  verifyPassword,
  extractToken,
  setSessionCookie,
  clearSessionCookie,
  bootstrapAdminIfConfigured,
  ensureJudgeDemoAccountLocal,
  ensureJudgeDemoInSupabase,
  optionalAuth,
  requireAuth,
  requireRole,
  registerLocalUser,
  registerWithSupabaseOrLocal,
  loginLocalUser,
  loginWithSupabaseOrLocal,
  createSessionFromSupabaseToken,
  logoutSession,
  updateUserRole
};
