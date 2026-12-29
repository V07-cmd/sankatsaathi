'use strict';

// End-to-end verification for:
// 1. Judge / Test Demo Account (3 pre-loaded cases, citizen isolation, intact audit chain)
// 2. Supabase SQL + Auth integration (accounts & cases created on another laptop, OAuth session exchange,
//    SQL profiles role loading, signup confirmation handling, and private storage fallback)
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP_PORT = 3299;
const MOCK_SB_PORT = 3300;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const SB_URL = `http://127.0.0.1:${MOCK_SB_PORT}`;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ss_sb_login_'));

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
  'hex'
);

async function waitForServer(url, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server did not start at ${url}`);
}

async function reqJson(base, urlPath, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== null && !(body instanceof FormData)) h['Content-Type'] = 'application/json';
  const r = await fetch(`${base}${urlPath}`, {
    method,
    headers: h,
    body: body === null ? undefined : body instanceof FormData ? body : JSON.stringify(body)
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, json, text };
}

function makeFakeJwt(sub) {
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const pay = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  return `${hdr}.${pay}.mock_signature`;
}

function createMockSupabase() {
  const OTHER_LAPTOP_UID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const OAUTH_UID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const REMOTE_CASE_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
  const REMOTE_EVIDENCE_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4';
  const REMOTE_OBJ_PATH = `${REMOTE_CASE_ID}/${REMOTE_EVIDENCE_ID}`;

  const authUsers = new Map([
    ['other.laptop@example.com', {
      id: OTHER_LAPTOP_UID,
      email: 'other.laptop@example.com',
      password: 'LaptopPassword!1',
      email_confirmed_at: new Date().toISOString(),
      user_metadata: { name: 'Laptop One User' },
      app_metadata: { provider: 'email' }
    }],
    ['oauth.google@example.com', {
      id: OAUTH_UID,
      email: 'oauth.google@example.com',
      password: null,
      email_confirmed_at: new Date().toISOString(),
      user_metadata: { name: 'Google Citizen' },
      app_metadata: { provider: 'google' }
    }]
  ]);

  const tokenToEmail = new Map([
    [makeFakeJwt(OTHER_LAPTOP_UID), 'other.laptop@example.com'],
    [makeFakeJwt(OAUTH_UID), 'oauth.google@example.com']
  ]);

  const profiles = new Map([
    [OTHER_LAPTOP_UID, { id: OTHER_LAPTOP_UID, email: 'other.laptop@example.com', name: 'Laptop One User', role: 'officer', created_at: new Date().toISOString() }],
    [OAUTH_UID, { id: OAUTH_UID, email: 'oauth.google@example.com', name: 'Google Citizen', role: 'citizen', created_at: new Date().toISOString() }]
  ]);

  const cases = [
    {
      id: REMOTE_CASE_ID,
      ticket_code: 'SS-LAPTOP-901',
      owner_id: OTHER_LAPTOP_UID,
      title: 'Cross-laptop synced water pipe leak',
      category: 'Water Leak',
      department: 'municipal',
      department_name: 'Municipality / Civic Body (Simulated)',
      urgency: 'high',
      status: 'filed',
      is_hazard: false,
      is_simulated: true,
      location: { type: 'Point', coordinates: [77.5946, 12.9716] },
      location_label: 'MG Road, Bengaluru',
      area_key: 'mg road',
      sla_hours: 72,
      due_at: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
      created_at: new Date(Date.now() - 3600 * 1000).toISOString(),
      updated_at: new Date(Date.now() - 1800 * 1000).toISOString()
    }
  ];
  const reports = [
    {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee5',
      case_id: REMOTE_CASE_ID,
      user_id: OTHER_LAPTOP_UID,
      description: 'Filed from another laptop: water main leaking near MG Road metro.',
      language_code: 'en-IN',
      created_at: new Date(Date.now() - 3600 * 1000).toISOString()
    }
  ];
  const replies = [];
  const evidence = [
    {
      id: REMOTE_EVIDENCE_ID,
      case_id: REMOTE_CASE_ID,
      uploaded_by: OTHER_LAPTOP_UID,
      storage_path: REMOTE_OBJ_PATH,
      mime_type: 'image/png',
      size_bytes: TINY_PNG.length,
      sha256_hash: crypto.createHash('sha256').update(TINY_PNG).digest('hex'),
      kind: 'initial',
      is_reused: false,
      metadata_stripped: true,
      created_at: new Date(Date.now() - 3600 * 1000).toISOString()
    }
  ];
  const caseEvents = [
    {
      id: 1,
      case_id: REMOTE_CASE_ID,
      actor_id: OTHER_LAPTOP_UID,
      event_type: 'case_created',
      from_status: null,
      to_status: 'filed',
      details: { source: 'other_laptop' },
      created_at: new Date(Date.now() - 3600 * 1000).toISOString()
    }
  ];
  const storageObjects = new Map([[REMOTE_OBJ_PATH, TINY_PNG]]);

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const u = new URL(req.url, SB_URL);
      const sendJson = (code, data) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      let jsonBody = {};
      try { jsonBody = JSON.parse(rawBody.toString('utf8')); } catch {}

      // Auth endpoints
      if (u.pathname === '/auth/v1/token' && u.searchParams.get('grant_type') === 'password') {
        const email = String(jsonBody.email || '').trim().toLowerCase();
        const user = authUsers.get(email);
        if (!user || user.password !== jsonBody.password) {
          return sendJson(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
        }
        const tok = makeFakeJwt(user.id);
        tokenToEmail.set(tok, email);
        return sendJson(200, { access_token: tok, token_type: 'bearer', user });
      }

      if (u.pathname === '/auth/v1/signup' && req.method === 'POST') {
        const email = String(jsonBody.email || '').trim().toLowerCase();
        if (authUsers.has(email)) {
          return sendJson(422, { msg: 'User already registered' });
        }
        const id = crypto.randomUUID();
        const user = {
          id,
          email,
          password: jsonBody.password,
          email_confirmed_at: jsonBody.email === 'pending.confirm@example.com' ? null : new Date().toISOString(),
          user_metadata: jsonBody.data || {},
          app_metadata: { provider: 'email' },
          created_at: new Date().toISOString()
        };
        authUsers.set(email, user);
        if (jsonBody.email === 'pending.confirm@example.com') {
          return sendJson(200, { user });
        }
        const tok = makeFakeJwt(id);
        tokenToEmail.set(tok, email);
        return sendJson(200, { access_token: tok, user });
      }

      if (u.pathname === '/auth/v1/user' && req.method === 'GET') {
        const auth = String(req.headers.authorization || '');
        const tok = auth.replace(/^Bearer\s+/i, '').trim();
        const email = tokenToEmail.get(tok);
        const user = email ? authUsers.get(email) : null;
        if (!user) return sendJson(401, { message: 'Invalid JWT' });
        return sendJson(200, user);
      }

      if (u.pathname === '/auth/v1/admin/users' && req.method === 'POST') {
        const email = String(jsonBody.email || '').trim().toLowerCase();
        if (authUsers.has(email)) return sendJson(422, { msg: 'Already exists' });
        const id = crypto.randomUUID();
        const user = {
          id,
          email,
          password: jsonBody.password,
          email_confirmed_at: new Date().toISOString(),
          user_metadata: jsonBody.user_metadata || {},
          app_metadata: { provider: 'email' },
          created_at: new Date().toISOString()
        };
        authUsers.set(email, user);
        return sendJson(201, user);
      }

      if (u.pathname === '/auth/v1/admin/users' && req.method === 'GET') {
        return sendJson(200, { users: [...authUsers.values()] });
      }

      // Storage endpoints
      if (u.pathname === '/storage/v1/bucket/case-evidence' && req.method === 'GET') {
        return sendJson(200, { id: 'case-evidence', name: 'case-evidence', public: false });
      }
      if (u.pathname.startsWith('/storage/v1/object/case-evidence/')) {
        const objPath = u.pathname.replace('/storage/v1/object/case-evidence/', '');
        if (req.method === 'POST') {
          storageObjects.set(objPath, rawBody);
          return sendJson(200, { Key: objPath });
        }
        if (req.method === 'GET') {
          const bytes = storageObjects.get(objPath);
          if (!bytes) return sendJson(404, { error: 'Not found' });
          res.writeHead(200, { 'Content-Type': 'image/png' });
          return res.end(bytes);
        }
      }

      // PostgREST SQL endpoints
      if (u.pathname === '/rest/v1/profiles') {
        if (req.method === 'POST') {
          if (jsonBody?.id) profiles.set(jsonBody.id, { ...profiles.get(jsonBody.id), ...jsonBody });
          return sendJson(201, {});
        }
        const idEq = u.searchParams.get('id')?.replace(/^eq\./, '');
        const emailEq = u.searchParams.get('email')?.replace(/^eq\./, '');
        let rows = [...profiles.values()];
        if (idEq) rows = rows.filter((p) => p.id === idEq);
        if (emailEq) rows = rows.filter((p) => p.email === emailEq);
        return sendJson(200, rows);
      }

      if (u.pathname === '/rest/v1/cases') {
        if (req.method === 'POST') {
          const idx = cases.findIndex((c) => c.id === jsonBody.id);
          if (idx >= 0) cases[idx] = { ...cases[idx], ...jsonBody };
          else cases.push(jsonBody);
          return sendJson(201, {});
        }
        const idEq = u.searchParams.get('id')?.replace(/^eq\./, '');
        const ownerEq = u.searchParams.get('owner_id')?.replace(/^eq\./, '');
        let rows = [...cases];
        if (idEq) rows = rows.filter((c) => c.id === idEq);
        if (ownerEq) rows = rows.filter((c) => c.owner_id === ownerEq);
        return sendJson(200, rows);
      }

      if (u.pathname === '/rest/v1/reports') {
        if (req.method === 'POST') { reports.push(jsonBody); return sendJson(201, {}); }
        const cidIn = u.searchParams.get('case_id')?.match(/^in\.\((.+)\)$/)?.[1]?.split(',') || null;
        return sendJson(200, cidIn ? reports.filter((r) => cidIn.includes(r.case_id)) : reports);
      }

      if (u.pathname === '/rest/v1/department_replies') {
        if (req.method === 'POST') { replies.push(jsonBody); return sendJson(201, {}); }
        const cidIn = u.searchParams.get('case_id')?.match(/^in\.\((.+)\)$/)?.[1]?.split(',') || null;
        return sendJson(200, cidIn ? replies.filter((r) => cidIn.includes(r.case_id)) : replies);
      }

      if (u.pathname === '/rest/v1/evidence_photos') {
        if (req.method === 'POST') { evidence.push(jsonBody); return sendJson(201, {}); }
        const idEq = u.searchParams.get('id')?.replace(/^eq\./, '');
        const cidIn = u.searchParams.get('case_id')?.match(/^in\.\((.+)\)$/)?.[1]?.split(',') || null;
        let rows = [...evidence];
        if (idEq) rows = rows.filter((e) => e.id === idEq);
        if (cidIn) rows = rows.filter((e) => cidIn.includes(e.case_id));
        return sendJson(200, rows);
      }

      if (u.pathname === '/rest/v1/case_events') {
        if (req.method === 'POST') { caseEvents.push({ id: caseEvents.length + 1, ...jsonBody }); return sendJson(201, {}); }
        const cidIn = u.searchParams.get('case_id')?.match(/^in\.\((.+)\)$/)?.[1]?.split(',') || null;
        return sendJson(200, cidIn ? caseEvents.filter((e) => cidIn.includes(e.case_id)) : caseEvents);
      }

      return sendJson(404, { error: `Unhandled mock Supabase path: ${u.pathname}` });
    });
  });

  return { server, oauthToken: makeFakeJwt(OAUTH_UID), remoteCaseId: REMOTE_CASE_ID, remoteEvidenceId: REMOTE_EVIDENCE_ID };
}

function startApp(extraEnv = {}) {
  return spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      STORE_PATH: path.join(TMP_DIR, extraEnv._storeFile || 'store.json'),
      OUTBOX_PATH: path.join(TMP_DIR, 'outbox.json'),
      FINGERPRINTS_PATH: path.join(TMP_DIR, 'fp.json'),
      PRIVATE_PHOTO_DIR: path.join(TMP_DIR, 'photos'),
      SARVAM_API_KEY: '',
      ESCALATION_JOB_INTERVAL_MS: '300000',
      ...extraEnv
    },
    stdio: 'pipe'
  });
}

(async () => {
  // Check frontend markup contains upgraded login modal & never leaks service_role key
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('authSupabaseStatusBanner'), 'Login modal must show Supabase SQL status banner');
  assert.ok(html.includes('authJudgeDemoBox'), 'Login modal must include Judge Demo account box');
  assert.ok(html.includes('loginAsJudgeDemo'), 'Login modal must wire 1-click Judge Demo login');
  assert.ok(html.includes('/api/auth/supabase-session'), 'Frontend must handle Supabase OAuth session exchange');
  assert.ok(!html.includes('SUPABASE_SERVICE_ROLE_KEY'), 'Never reference service role key in browser HTML');

  // -------------------------------------------------------------------------
  // PART 1: Offline / Local Mode + Judge Demo Account
  // -------------------------------------------------------------------------
  let proc = startApp({ _storeFile: 'store_local.json', SUPABASE_URL: '', SUPABASE_ANON_KEY: '', SUPABASE_SERVICE_ROLE_KEY: '' });
  try {
    await waitForServer(`${BASE}/api/health`);

    const cfg = await reqJson(BASE, '/api/auth/config');
    assert.strictEqual(cfg.status, 200);
    assert.strictEqual(cfg.json.judge_demo_available, true);
    assert.strictEqual(cfg.json.judge_demo.email, 'judge.demo@example.com');

    const demoLogin = await reqJson(BASE, '/api/auth/login', {
      method: 'POST',
      body: { email: cfg.json.judge_demo.email, password: cfg.json.judge_demo.password }
    });
    assert.strictEqual(demoLogin.status, 200);
    assert.strictEqual(demoLogin.json.user.role, 'citizen');
    assert.ok(demoLogin.headers.get('set-cookie')?.includes('ss_session='));

    const demoCases = await reqJson(BASE, '/api/cases', { token: demoLogin.json.token });
    assert.strictEqual(demoCases.status, 200);
    assert.strictEqual(demoCases.json.count, 3, 'Judge demo account must have 3 pre-loaded demo cases');
    assert.ok(demoCases.json.cases.some((c) => c.status === 'claimed_fixed'), 'Must include claimed_fixed case for Fix Check demo');

    // Separate citizen cannot see Judge demo's private cases
    const normalReg = await reqJson(BASE, '/api/auth/register', {
      method: 'POST',
      body: { email: 'normal.citizen@example.com', password: 'NormalPassword!1', name: 'Normal' }
    });
    assert.strictEqual(normalReg.status, 201);
    const normalCases = await reqJson(BASE, '/api/cases', { token: normalReg.json.token });
    assert.strictEqual(normalCases.json.count, 0, 'Judge demo cases must remain isolated from other users');

    const audit = await reqJson(BASE, '/api/audit/verify');
    assert.strictEqual(audit.status, 200);
    assert.strictEqual(audit.json.ok, true, 'Demo seeding must keep SHA-256 audit chain intact');
    console.log('✓ PART 1 PASSED: Judge Demo Account + 3 cases + isolation + valid audit chain');
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
  }

  // -------------------------------------------------------------------------
  // PART 2: Connected SQL Supabase Mode (simulating account made on diff laptop)
  // -------------------------------------------------------------------------
  const mockSb = createMockSupabase();
  await new Promise((resolve) => mockSb.server.listen(MOCK_SB_PORT, '127.0.0.1', resolve));
  proc = startApp({
    _storeFile: 'store_supabase.json',
    SUPABASE_URL: SB_URL,
    SUPABASE_ANON_KEY: 'mock-anon-key-valid',
    SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key-valid'
  });

  try {
    await waitForServer(`${BASE}/api/health`);

    const cfg = await reqJson(BASE, '/api/auth/config');
    assert.strictEqual(cfg.status, 200);
    assert.strictEqual(cfg.json.supabase_configured, true);
    assert.strictEqual(cfg.json.supabase_auth_configured, true);
    assert.strictEqual(cfg.json.google_oauth_available, true);
    assert.strictEqual(cfg.json.storage_mode, 'supabase_sql_and_local_mirror');

    const sbStatus = await reqJson(BASE, '/api/supabase/status');
    assert.strictEqual(sbStatus.status, 200);
    assert.strictEqual(sbStatus.json.connected, true);
    assert.strictEqual(sbStatus.json.profiles_ready, true);
    assert.strictEqual(sbStatus.json.bucket_exists, true);
    assert.strictEqual(sbStatus.json.bucket_is_private, true);

    // 1) Sign in with an account created in Supabase on ANOTHER laptop (not in local store.json!)
    const laptopLogin = await reqJson(BASE, '/api/auth/login', {
      method: 'POST',
      body: { email: 'other.laptop@example.com', password: 'LaptopPassword!1' }
    });
    assert.strictEqual(laptopLogin.status, 200);
    assert.strictEqual(laptopLogin.json.auth_provider, 'supabase');
    assert.strictEqual(laptopLogin.json.user.role, 'officer', 'Must load role from Supabase SQL profiles table!');
    const laptopToken = laptopLogin.json.token;

    // 2) Cross-laptop cases & PostGIS coords & private Storage photo hydrate automatically
    const laptopCases = await reqJson(BASE, '/api/cases', { token: laptopToken });
    assert.strictEqual(laptopCases.status, 200);
    const syncedCase = laptopCases.json.cases.find((c) => c.id === mockSb.remoteCaseId);
    assert.ok(syncedCase, 'Case created on another laptop must hydrate from Supabase SQL!');
    assert.strictEqual(syncedCase.lat, 12.9716);
    assert.strictEqual(syncedCase.lng, 77.5946);
    assert.ok(syncedCase.events.length >= 1, 'Remote case events must hydrate for display');

    const evPhoto = await fetch(`${BASE}/api/evidence/${mockSb.remoteEvidenceId}`, {
      headers: { Authorization: `Bearer ${laptopToken}` }
    });
    assert.strictEqual(evPhoto.status, 200, 'Evidence photo from other laptop must load from Supabase Storage!');
    assert.deepStrictEqual(Buffer.from(await evPhoto.arrayBuffer()), TINY_PNG);

    // Local tamper-evident audit chain must STILL stay intact after remote case hydration!
    const auditAfter = await reqJson(BASE, '/api/audit/verify');
    assert.strictEqual(auditAfter.status, 200);
    assert.strictEqual(auditAfter.json.ok, true);

    // 3) Google OAuth session exchange (/api/auth/supabase-session)
    const oauthEx = await reqJson(BASE, '/api/auth/supabase-session', {
      method: 'POST',
      body: { access_token: mockSb.oauthToken }
    });
    assert.strictEqual(oauthEx.status, 200);
    assert.strictEqual(oauthEx.json.user.email, 'oauth.google@example.com');
    assert.ok(oauthEx.headers.get('set-cookie')?.includes('ss_session='));

    // 4) Signup via Supabase (both instant session and email-confirmation-pending)
    const regInstant = await reqJson(BASE, '/api/auth/register', {
      method: 'POST',
      body: { email: 'new.sb.user@example.com', password: 'StrongPassword!1', name: 'New User', role: 'admin' }
    });
    assert.strictEqual(regInstant.status, 201);
    assert.strictEqual(regInstant.json.user.role, 'citizen', 'Supabase signup must still enforce citizen role');
    assert.ok(regInstant.json.token);

    const regConfirm = await reqJson(BASE, '/api/auth/register', {
      method: 'POST',
      body: { email: 'pending.confirm@example.com', password: 'StrongPassword!1', name: 'Pending User' }
    });
    assert.strictEqual(regConfirm.status, 201);
    assert.strictEqual(regConfirm.json.requires_email_confirmation, true);
    assert.strictEqual(regConfirm.json.token, null);

    // 5) Judge demo account also works seamlessly in Supabase mode
    const demoSbLogin = await reqJson(BASE, '/api/auth/login', {
      method: 'POST',
      body: { email: 'judge.demo@example.com', password: 'JudgeDemo!2026' }
    });
    assert.strictEqual(demoSbLogin.status, 200);
    assert.strictEqual(demoSbLogin.json.auth_provider, 'supabase');
    const demoSbCases = await reqJson(BASE, '/api/cases', { token: demoSbLogin.json.token });
    assert.strictEqual(demoSbCases.status, 200);
    assert.strictEqual(demoSbCases.json.count, 3);

    console.log('✓ PART 2 PASSED: Supabase SQL Auth, cross-laptop sync, Google OAuth exchange, Storage & Judge demo!');
    console.log('\nALL SUPABASE LOGIN & JUDGE DEMO CHECKS PASSED!');
  } finally {
    proc.kill('SIGTERM');
    mockSb.server.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
