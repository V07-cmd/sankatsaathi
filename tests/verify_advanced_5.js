'use strict';

// End-to-end verification suite for the 5 advanced civic-tech modules:
// 1. 3D damage scan (point-cloud volume/depth + fake vs real repair comparison + GPU queue honesty)
// 2. Ghost camera (reused-image SHA-256 detection + spot match fallback/OpenCV)
// 3. Autonomous drain sensor (auth token, ultrasonic spike rejection, 3-reading auto-case, silent fault)
// 4. Anonymous "Me too" (no login/cookie, zero IP/UA/user_id stored, duplicate nullifier 409)
// 5. Repair crew brain (hazard-weighted prioritization, dynamic replan, cross-user privacy)
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const PORT = 3298;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ss_adv5_'));
const STORE_PATH = path.join(TMP_DIR, 'store.json');
const OUTBOX_PATH = path.join(TMP_DIR, 'outbox.json');
const FP_PATH = path.join(TMP_DIR, 'fingerprints.json');
const IOT_TOKEN = 'esp32-secret-test-token';

// Valid minimal 1x1 PNG + generated distinct valid 1x1 blue PNG
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082',
  'hex'
);
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makeSolidPng(r, g, b, a = 255) {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  const idat = zlib.deflateSync(Buffer.from([0, r, g, b, a]));
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}
const ALT_PNG = makeSolidPng(0, 120, 255, 255);

function makePotholeCloud(depthM) {
  const pts = [];
  for (let x = 0; x <= 4; x += 1) {
    for (let y = 0; y <= 4; y += 1) {
      const inner = x > 0 && x < 4 && y > 0 && y < 4;
      pts.push([x * 0.25, y * 0.25, inner ? -depthM : 0]);
    }
  }
  return pts;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function startServer() {
  return spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      STORE_PATH,
      OUTBOX_PATH,
      FINGERPRINTS_PATH: FP_PATH,
      SARVAM_API_KEY: '',
      API_RATE_LIMIT_MAX: '1000',
      IOT_DEVICE_TOKEN: IOT_TOKEN,
      ALLOW_SYNTHETIC_TEST_VIDEO: '1',
      BOOTSTRAP_ADMIN_EMAIL: 'admin@example.com',
      BOOTSTRAP_ADMIN_PASSWORD: 'AdminAdvPassword!9',
      ESCALATION_JOB_INTERVAL_MS: '300000'
    },
    stdio: 'pipe'
  });
}

async function waitForServer(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('Server failed to start');
}

async function reqJson(urlPath, { method = 'GET', token = null, headers = {}, body = null } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== null && !(body instanceof FormData)) h['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: h,
    body: body === null ? undefined : body instanceof FormData ? body : JSON.stringify(body)
  });
  const json = await r.json().catch(() => null);
  return { status: r.status, json };
}

(async () => {
  const proc = startServer();
  let serverStderr = '';
  proc.stderr.on('data', (d) => { serverStderr += d.toString(); });
  try {
    await waitForServer();

    // Create User 1 and User 2
    const u1 = await reqJson('/api/auth/register', {
      method: 'POST',
      body: { email: 'adv_u1@example.com', password: 'AdvPassword!1', name: 'Resident One' }
    });
    assert.strictEqual(u1.status, 201);
    const token1 = u1.json.token;

    const u2 = await reqJson('/api/auth/register', {
      method: 'POST',
      body: { email: 'adv_u2@example.com', password: 'AdvPassword!2', name: 'Resident Two' }
    });
    assert.strictEqual(u2.status, 201);
    const token2 = u2.json.token;

    const admin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@example.com', password: 'AdminAdvPassword!9' }
    });
    assert.strictEqual(admin.status, 200);
    const adminToken = admin.json.token;

    // Create a pothole case with an initial photo (private non-hazard case for 3D Scan + Ghost Camera + RLS tests)
    const fdInit = new FormData();
    fdInit.append('description', 'Deep pothole near bus depot entrance');
    fdInit.append('category', 'Pothole');
    fdInit.append('department', 'pwd');
    fdInit.append('location_label', 'Bus Depot Gate');
    fdInit.append('lat', '22.5760');
    fdInit.append('lng', '88.3680');
    fdInit.append('urgency', 'low');
    fdInit.append('photo', new Blob([TINY_PNG], { type: 'image/png' }), 'initial.png');

    const created = await reqJson('/api/reports', { method: 'POST', token: token1, body: fdInit });
    assert.strictEqual(created.status, 201, `Report create failed: ${JSON.stringify(created.json)}`);
    const caseId = created.json.case.id;

    // -----------------------------------------------------------------------
    // 1. 3D DAMAGE SCAN
    // -----------------------------------------------------------------------
    const scanBefore = await reqJson(`/api/cases/${caseId}/scan`, {
      method: 'POST',
      token: token1,
      body: { stage: 'before', kind: 'pothole', reference_object: 'coin_10rs', mesh_points: makePotholeCloud(0.20) }
    });
    assert.strictEqual(scanBefore.status, 201);
    assert.ok(scanBefore.json.scan.metrics.volume_liters > 0, 'Before scan volume must be > 0');

    const scanFakeAfter = await reqJson(`/api/cases/${caseId}/scan`, {
      method: 'POST',
      token: token1,
      body: { stage: 'after', kind: 'pothole', reference_object: 'coin_10rs', mesh_points: makePotholeCloud(0.16) }
    });
    const fakeCompare = await reqJson(`/api/cases/${caseId}/scan/compare`, {
      method: 'POST',
      token: token1,
      body: { before_scan_id: scanBefore.json.scan.id, after_scan_id: scanFakeAfter.json.scan.id }
    });
    assert.strictEqual(fakeCompare.status, 200);
    assert.strictEqual(fakeCompare.json.comparison.fake_repair_flag, true, 'Shallow patch must flag fake repair');
    assert.strictEqual(fakeCompare.json.comparison.verdict, 'repair_incomplete_or_suspicious');

    const scanRealAfter = await reqJson(`/api/cases/${caseId}/scan`, {
      method: 'POST',
      token: token1,
      body: { stage: 'after', kind: 'pothole', reference_object: 'coin_10rs', mesh_points: makePotholeCloud(0.02) }
    });
    const realCompare = await reqJson(`/api/cases/${caseId}/scan/compare`, {
      method: 'POST',
      token: token1,
      body: { before_scan_id: scanBefore.json.scan.id, after_scan_id: scanRealAfter.json.scan.id }
    });
    assert.strictEqual(realCompare.status, 200);
    assert.strictEqual(realCompare.json.comparison.fake_repair_flag, false);
    assert.strictEqual(realCompare.json.comparison.verdict, 'repair_shape_confirmed');

    // Video upload without GPU COLMAP should honestly queue
    const fdVideo = new FormData();
    fdVideo.append('video', new Blob([Buffer.from('fake-mp4-bytes')], { type: 'video/mp4' }), 'footpath.mp4');
    fdVideo.append('reference_object', 'a4_sheet');
    const vidScan = await reqJson(`/api/cases/${caseId}/scan`, { method: 'POST', token: token1, body: fdVideo });
    assert.strictEqual(vidScan.status, 201);
    assert.strictEqual(vidScan.json.scan.status, 'queued_gpu_worker');

    // Cross-user privacy on scans
    const scanDenied = await reqJson(`/api/cases/${caseId}/scans`, { token: token2 });
    assert.strictEqual(scanDenied.status, 403);
    console.log('✓ 1. 3D Damage Scan passed (fake repair flagged, real repair confirmed, GPU queue honest, RLS enforced)');

    // -----------------------------------------------------------------------
    // 2. GHOST CAMERA
    // -----------------------------------------------------------------------
    const fdSame = new FormData();
    fdSame.append('photo', new Blob([TINY_PNG], { type: 'image/png' }), 'reuse.png');
    const ghostSame = await reqJson(`/api/cases/${caseId}/ghost-match`, { method: 'POST', token: token1, body: fdSame });
    assert.strictEqual(ghostSame.status, 200);
    assert.strictEqual(ghostSame.json.match.identical_reused_image, true);
    assert.strictEqual(ghostSame.json.match.matcher, 'exact_sha256');

    const fdAlt = new FormData();
    fdAlt.append('photo', new Blob([ALT_PNG], { type: 'image/png' }), 'fresh.png');
    const ghostAlt = await reqJson(`/api/cases/${caseId}/ghost-match`, { method: 'POST', token: token1, body: fdAlt });
    assert.strictEqual(ghostAlt.status, 200);
    assert.strictEqual(ghostAlt.json.match.identical_reused_image, false);
    assert.ok(['opencv_orb_ransac', 'matcher_unavailable'].includes(ghostAlt.json.match.matcher));
    console.log(`✓ 2. Ghost Camera passed (exact reuse caught, matcher=${ghostAlt.json.match.matcher})`);

    // -----------------------------------------------------------------------
    // 3. AUTONOMOUS DRAIN SENSOR (ESP32 + ultrasonic)
    // -----------------------------------------------------------------------
    const badTok = await reqJson('/api/iot/drain/reading', {
      method: 'POST',
      headers: { 'x-device-token': 'wrong-token' },
      body: { sensor_id: 'DRAIN-1', water_level_cm: 50, drain_depth_cm: 150 }
    });
    assert.strictEqual(badTok.status, 401);

    const postReading = (level) => reqJson('/api/iot/drain/reading', {
      method: 'POST',
      headers: { 'x-device-token': IOT_TOKEN },
      body: {
        sensor_id: 'DRAIN-WARD14-01',
        water_level_cm: level,
        drain_depth_cm: 150,
        area_key: 'salt lake',
        location_label: 'Block B Drain, Salt Lake',
        lat: 22.5867,
        lng: 88.4178
      }
    });

    await postReading(40);
    await postReading(42);
    const spikeRes = await postReading(145);
    assert.strictEqual(spikeRes.status, 200);
    assert.strictEqual(spikeRes.json.reading.is_noise_spike, true, 'Sudden glitch spike must be rejected');
    assert.strictEqual(spikeRes.json.opened_case, null);

    // Sensor recovers to baseline, then experiences a sustained rising flood
    await postReading(43);
    let openedDrainCase = null;
    for (const lvl of [75, 100, 125, 128, 130, 132, 134]) {
      const r = await postReading(lvl);
      if (r.json.opened_case) { openedDrainCase = r.json.opened_case; break; }
    }
    assert.ok(openedDrainCase, 'Sustained >=80% water rise for 3 filtered readings must auto-open a hazard case');
    assert.strictEqual(openedDrainCase.category, 'Drain Overflow');

    const hazards = await reqJson('/api/hazards?area=salt%20lake');
    assert.strictEqual(hazards.status, 200);
    assert.ok(hazards.json.hazards.some((h) => h.id === openedDrainCase.id), 'Auto-opened drain hazard must appear publicly');

    // Verify citizen CANNOT advance global Time Machine clock (403!), only admin can!
    const citizenTm = await reqJson('/api/timemachine/advance', { method: 'POST', token: token1, body: { hours: 1 } });
    assert.strictEqual(citizenTm.status, 403, 'Citizen must not mutate global Time Machine clock!');
    // Silent sensor fault detection after advancing Time Machine clock by 1 hour (as admin)
    await reqJson('/api/timemachine/advance', { method: 'POST', token: adminToken, body: { hours: 1 } });
    const badHb = await reqJson('/api/iot/drains/check-heartbeat', { method: 'POST' });
    assert.strictEqual(badHb.status, 401, 'Heartbeat check must require x-device-token!');
    const hb = await reqJson('/api/iot/drains/check-heartbeat', { method: 'POST', headers: { 'x-device-token': IOT_TOKEN } });
    assert.strictEqual(hb.status, 200);
    assert.strictEqual(hb.json.silent_count, 1);
    assert.strictEqual(hb.json.silent_sensors[0].status, 'silent_fault');
    // Infinity clock advance must return 400 (not brick clock permanently!)
    const infTm = await reqJson('/api/timemachine/advance', { method: 'POST', token: adminToken, body: { hours: 1e15 } });
    assert.strictEqual(infTm.status, 400);
    console.log('✓ 3. Autonomous ESP32 Drain Sensor passed (token auth, spike filtered, auto-case opened, silent fault raised, clock hardened)');

    // -----------------------------------------------------------------------
    // 4. ANONYMOUS "ME TOO" (Semaphore-compatible ZK, NO auth, NO IP logged)
    // -----------------------------------------------------------------------
    const commitment = sha256('resident-secret-salt-001');
    const regZk = await reqJson('/api/zk/register-commitment', {
      method: 'POST',
      token: token1,
      body: { identity_commitment: commitment }
    });
    assert.strictEqual(regZk.status, 201);
    // Sybil prevention: second registration from same account blocked with 409!
    const regZkDup = await reqJson('/api/zk/register-commitment', {
      method: 'POST',
      token: token1,
      body: { identity_commitment: sha256('sybil-second-commitment') }
    });
    assert.strictEqual(regZkDup.status, 409, 'Sybil double registration must return 409!');

    // Private non-hazard case must NOT be exposed anonymously via /metoo!
    const privMetoo = await reqJson(`/api/cases/${caseId}/metoo`);
    assert.strictEqual(privMetoo.status, 404, 'Private non-hazard case must not accept anonymous /metoo!');

    // Public auto-opened drain hazard case IS eligible for anonymous "Me too"
    const pubCaseId = openedDrainCase.id;
    const meta = await reqJson(`/api/cases/${pubCaseId}/metoo`);
    assert.strictEqual(meta.status, 200);
    assert.strictEqual(meta.json.privacy_guarantees.ip_logged, false);
    const nullifierHash = sha256(`${commitment}:${meta.json.external_nullifier}`);
    const bindingHash = sha256(`${commitment}:${pubCaseId}`);

    // Submit vote with NO login token and spoofed IP + User-Agent
    const vote1 = await reqJson(`/api/cases/${pubCaseId}/metoo`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': '203.0.113.42', 'User-Agent': 'SecretBrowser/1.0' },
      body: { merkle_root: meta.json.merkle_root, nullifier_hash: nullifierHash, proof: { binding_hash: bindingHash } }
    });
    assert.strictEqual(vote1.status, 201);
    assert.strictEqual(vote1.json.anonymous_support_count, 1);

    // Replay same nullifier -> 409 blocked
    const voteDup = await reqJson(`/api/cases/${pubCaseId}/metoo`, {
      method: 'POST',
      body: { merkle_root: meta.json.merkle_root, nullifier_hash: nullifierHash, proof: { binding_hash: bindingHash } }
    });
    assert.strictEqual(voteDup.status, 409);

    // Verify ZERO PII / IP / User-Agent / user_id in persisted store for ZK tables
    const rawStore = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    const zkBlob = JSON.stringify({ c: rawStore.zk_commitments, n: rawStore.metoo_nullifiers });
    assert.ok(!zkBlob.includes('203.0.113.42'), 'Client IP must never be persisted!');
    assert.ok(!zkBlob.includes('SecretBrowser'), 'User-Agent must never be persisted!');
    assert.ok(!zkBlob.includes(u1.json.user.id), 'Resident user_id must never be linked to ZK commitment or vote!');
    console.log(`✓ 4. Anonymous "Me too" passed (no auth, sybil blocked, private hidden, dup blocked 409, zero IP/UA/user_id stored, mode=${vote1.json.proof_mode})`);

    // -----------------------------------------------------------------------
    // 5. REPAIR CREW BRAIN (OR-Tools / danger-weighted 2-opt)
    // -----------------------------------------------------------------------
    const farLow = await reqJson('/api/reports', {
      method: 'POST',
      token: token1,
      body: {
        description: 'Minor garbage bin paint fading far north',
        category: 'Garbage',
        department: 'municipal',
        location_label: 'Far North Corner',
        lat: 22.6400,
        lng: 88.4300,
        urgency: 'low'
      }
    });
    assert.strictEqual(farLow.status, 201);

    const route1 = await reqJson('/api/crew/route', {
      method: 'POST',
      token: token1,
      body: { depot: { lat: 22.5726, lng: 88.3639, label: 'City Depot' } }
    });
    assert.strictEqual(route1.status, 200);
    assert.strictEqual(route1.json.stops.length, 2);

    // Add a NEW life-safety hazard -> replan must include it and prioritize it #1!
    const newHazard = await reqJson('/api/reports', {
      method: 'POST',
      token: token1,
      body: {
        description: 'Live sparking wire hanging over road near market!',
        category: 'Live Wire',
        department: 'electricity',
        location_label: 'Market Crossing',
        lat: 22.6050,
        lng: 88.3900
      }
    });
    assert.strictEqual(newHazard.status, 201);
    assert.strictEqual(newHazard.json.case.is_hazard, true);

    const route2 = await reqJson('/api/crew/route', {
      method: 'POST',
      token: token1,
      body: { depot: { lat: 22.5726, lng: 88.3639, label: 'City Depot' } }
    });
    assert.strictEqual(route2.status, 200);
    assert.strictEqual(route2.json.stops.length, 3, 'Replanned route must include newly arrived hazard');
    assert.strictEqual(route2.json.stops[0].id, newHazard.json.case.id, 'New live-wire hazard must jump to stop #1');

    // Cross-user privacy on crew route
    const routeU2 = await reqJson('/api/crew/route', { method: 'POST', token: token2, body: {} });
    assert.strictEqual(routeU2.status, 200);
    assert.strictEqual(routeU2.json.stops.length, 0, 'Unrelated user must not see User 1 cases in crew route');
    console.log(`✓ 5. Repair Crew Brain passed (solver=${route2.json.solver}, hazard prioritized #1, replan works, RLS enforced)`);

    // -----------------------------------------------------------------------
    // 6. HASH CHAIN STILL INTACT
    // -----------------------------------------------------------------------
    const audit = await reqJson('/api/audit/verify');
    assert.strictEqual(audit.status, 200);
    assert.strictEqual(audit.json.ok, true);
    console.log(`✓ 6. Tamper-evident audit chain verified intact (${audit.json.total_events} events)`);
    console.log('\nALL 5 ADVANCED FEATURE PROOFS PASSED!');
  } catch (err) {
    console.error('FAIL:', err);
    if (serverStderr) console.error('SERVER STDERR:\n', serverStderr);
    process.exitCode = 1;
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    // Also clean any scan video created under repo storage/scans during this test run
    const scansDir = path.join(__dirname, '..', 'storage', 'scans');
    if (fs.existsSync(scansDir)) {
      for (const f of fs.readdirSync(scansDir)) {
        try { fs.unlinkSync(path.join(scansDir, f)); } catch {}
      }
    }
  }
})();
