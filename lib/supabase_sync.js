'use strict';

// Zero-dependency Supabase Auth, Postgres SQL & Private Storage integration (Node 18+ fetch).
// Active ONLY when SUPABASE_URL + SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are set in .env.
// NEVER expose SUPABASE_SERVICE_ROLE_KEY to the browser or public endpoints.

const { isSupabaseAuthConfigured, isSupabaseConfigured } = require('./db');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v) {
  return UUID_RE.test(String(v || '').trim());
}

function getConfig() {
  return {
    url: (process.env.SUPABASE_URL || '').trim().replace(/\/$/, ''),
    serviceKey: (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
    anonKey: (process.env.SUPABASE_ANON_KEY || '').trim(),
    bucket: (process.env.SUPABASE_EVIDENCE_BUCKET || 'case-evidence').trim()
  };
}

function getSupabaseHost() {
  const { url } = getConfig();
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function anonHeaders(extra = {}) {
  const { anonKey } = getConfig();
  return {
    apikey: anonKey,
    'Content-Type': 'application/json',
    ...extra
  };
}

function serviceHeaders(extra = {}) {
  const { serviceKey } = getConfig();
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

function parsePostgisPoint(loc) {
  if (!loc) return { lat: null, lng: null };
  if (typeof loc === 'object' && Array.isArray(loc.coordinates) && loc.coordinates.length >= 2) {
    const lng = Number(loc.coordinates[0]);
    const lat = Number(loc.coordinates[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  }
  if (typeof loc === 'string') {
    const m = loc.match(/POINT\s*\(\s*([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s*\)/i);
    if (m) {
      const lng = Number(m[1]);
      const lat = Number(m[2]);
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    }
  }
  return { lat: null, lng: null };
}

async function verifySupabaseConnection() {
  const authConfigured = isSupabaseAuthConfigured();
  if (!isSupabaseConfigured()) {
    return {
      configured: false,
      auth_configured: authConfigured,
      connected: false,
      profiles_ready: false,
      project_host: getSupabaseHost(),
      mode: authConfigured ? 'supabase_auth_only' : 'local_json_store'
    };
  }
  const { url, bucket } = getConfig();
  try {
    const [dbResp, profResp, bucketResp] = await Promise.all([
      fetch(`${url}/rest/v1/cases?select=id&limit=1`, {
        headers: serviceHeaders(),
        signal: AbortSignal.timeout(6000)
      }),
      fetch(`${url}/rest/v1/profiles?select=id&limit=1`, {
        headers: serviceHeaders(),
        signal: AbortSignal.timeout(6000)
      }),
      fetch(`${url}/storage/v1/bucket/${encodeURIComponent(bucket)}`, {
        headers: serviceHeaders(),
        signal: AbortSignal.timeout(6000)
      })
    ]);

    let bucketPrivate = null;
    if (bucketResp.ok) {
      const b = await bucketResp.json().catch(() => null);
      bucketPrivate = b ? b.public === false : null;
    }

    return {
      configured: true,
      auth_configured: authConfigured,
      connected: dbResp.ok,
      schema_ready: dbResp.ok,
      profiles_ready: profResp.ok,
      db_status: dbResp.status,
      evidence_bucket: bucket,
      bucket_exists: bucketResp.ok,
      bucket_is_private: bucketPrivate,
      project_host: getSupabaseHost(),
      mode: dbResp.ok ? 'supabase' : 'supabase_error_fallback_local'
    };
  } catch (err) {
    return {
      configured: true,
      auth_configured: authConfigured,
      connected: false,
      schema_ready: false,
      profiles_ready: false,
      project_host: getSupabaseHost(),
      error: err.message,
      mode: 'supabase_error_fallback_local'
    };
  }
}

// ---------------------------------------------------------------------------
// Supabase Auth REST Helpers (GoTrue /auth/v1/*)
// ---------------------------------------------------------------------------
async function supabaseSignInWithPassword(email, password) {
  if (!isSupabaseAuthConfigured()) {
    return { ok: false, skipped: true, error: 'Supabase Auth not configured.' };
  }
  const { url } = getConfig();
  try {
    const resp = await fetch(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(7000)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.access_token || !data?.user?.id) {
      return {
        ok: false,
        status: resp.status,
        code: data?.error_code || data?.error || '',
        error: data?.error_description || data?.msg || data?.message || 'Invalid email or password.'
      };
    }
    return {
      ok: true,
      access_token: data.access_token,
      refresh_token: data.refresh_token || null,
      user: data.user
    };
  } catch (err) {
    return { ok: false, network_error: true, status: 502, error: err.message };
  }
}

async function supabaseSignUpWithPassword(email, password, name) {
  if (!isSupabaseAuthConfigured()) {
    return { ok: false, skipped: true, error: 'Supabase Auth not configured.' };
  }
  const { url } = getConfig();
  try {
    const resp = await fetch(`${url}/auth/v1/signup`, {
      method: 'POST',
      headers: anonHeaders(),
      body: JSON.stringify({
        email,
        password,
        data: { name }
      }),
      signal: AbortSignal.timeout(7000)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        code: data?.error_code || data?.code || '',
        error: data?.error_description || data?.msg || data?.message || 'Supabase signup failed.'
      };
    }
    const sbUser = data?.user || (data?.id ? data : null);
    const accessToken = data?.access_token || data?.session?.access_token || null;
    if (!sbUser?.id) {
      return { ok: false, status: 502, error: 'Unexpected Supabase signup response.' };
    }
    return {
      ok: true,
      user: sbUser,
      access_token: accessToken,
      requires_confirmation: !accessToken
    };
  } catch (err) {
    return { ok: false, network_error: true, status: 502, error: err.message };
  }
}

async function supabaseGetUser(accessToken) {
  if (!isSupabaseAuthConfigured() || !accessToken) return null;
  const { url } = getConfig();
  try {
    const resp = await fetch(`${url}/auth/v1/user`, {
      headers: anonHeaders({ Authorization: `Bearer ${accessToken}` }),
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function supabaseAdminEnsureDemoUser({ email, password, name }) {
  if (!isSupabaseConfigured()) return { skipped: true };
  const { url } = getConfig();
  try {
    // 1. Check if profile already exists in public.profiles
    const existingProfile = await fetchProfileFromSupabase(null, email);
    if (existingProfile?.id) {
      return { ok: true, id: existingProfile.id, profile: existingProfile, existed: true };
    }

    // 2. Create confirmed user in Supabase Auth via Admin API
    const createResp = await fetch(`${url}/auth/v1/admin/users`, {
      method: 'POST',
      headers: serviceHeaders(),
      body: JSON.stringify({
        email,
        password,
        email_confirm: true,
        user_metadata: { name }
      }),
      signal: AbortSignal.timeout(7000)
    });
    const created = await createResp.json().catch(() => ({}));
    let userId = created?.id || created?.user?.id || null;

    if (!userId) {
      // User may exist in auth.users without a public.profiles row; list admin users page 1
      const listResp = await fetch(`${url}/auth/v1/admin/users?page=1&per_page=100`, {
        headers: serviceHeaders(),
        signal: AbortSignal.timeout(7000)
      });
      if (listResp.ok) {
        const listed = await listResp.json().catch(() => ({}));
        const users = Array.isArray(listed?.users) ? listed.users : [];
        const match = users.find((u) => String(u.email || '').toLowerCase() === email.toLowerCase());
        if (match?.id) userId = match.id;
      }
    }

    if (!userId) {
      return { ok: false, status: createResp.status, error: created?.msg || created?.message || 'Could not ensure demo user.' };
    }

    const profile = {
      id: userId,
      email: email.toLowerCase(),
      name,
      role: 'citizen',
      created_at: new Date().toISOString()
    };
    await syncProfileToSupabase(profile);
    return { ok: true, id: userId, profile, existed: false };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Supabase SQL REST Helpers
// ---------------------------------------------------------------------------
async function restUpsert(table, row, onConflict = 'id') {
  if (!isSupabaseConfigured() || !row) return { skipped: true };
  const { url } = getConfig();
  const q = onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : '';
  const prefer = onConflict ? 'resolution=merge-duplicates,return=minimal' : 'return=minimal';
  try {
    const resp = await fetch(`${url}/rest/v1/${table}${q}`, {
      method: 'POST',
      headers: serviceHeaders({ Prefer: prefer }),
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(7000)
    });
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      console.warn(`[Supabase Sync ${table}] HTTP ${resp.status}: ${detail.slice(0, 180)}`);
      return { ok: false, status: resp.status };
    }
    return { ok: true };
  } catch (err) {
    console.warn(`[Supabase Sync ${table}] ${err.message}`);
    return { ok: false, error: err.message };
  }
}

async function fetchProfileFromSupabase(userId, email = null) {
  if (!isSupabaseConfigured()) return null;
  const { url } = getConfig();
  let filter = null;
  if (isUuid(userId)) {
    filter = `id=eq.${encodeURIComponent(userId)}`;
  } else if (typeof email === 'string' && email.includes('@')) {
    filter = `email=eq.${encodeURIComponent(email.trim().toLowerCase())}`;
  }
  if (!filter) return null;
  try {
    const resp = await fetch(`${url}/rest/v1/profiles?${filter}&select=id,email,name,role,created_at&limit=1`, {
      headers: serviceHeaders(),
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) return null;
    const rows = await resp.json().catch(() => []);
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  } catch {
    return null;
  }
}

async function syncProfileToSupabase(profile) {
  if (!isSupabaseConfigured() || !isUuid(profile?.id)) return { skipped: true };
  return restUpsert('profiles', {
    id: profile.id,
    email: profile.email || null,
    name: profile.name || null,
    role: ['citizen', 'officer', 'admin'].includes(profile.role) ? profile.role : 'citizen',
    created_at: profile.created_at || new Date().toISOString()
  }, 'id');
}

async function syncCaseToSupabase(c) {
  if (!isSupabaseConfigured() || !c || !isUuid(c.id)) return { skipped: true };
  const hasCoords = Number.isFinite(c.lat) && Number.isFinite(c.lng);
  return restUpsert('cases', {
    id: c.id,
    ticket_code: c.ticket_code || null,
    owner_id: isUuid(c.owner_id) ? c.owner_id : null,
    title: c.title || c.category || 'Civic Issue',
    category: c.category || 'Civic Issue',
    department: c.department || 'municipal',
    department_name: c.department_name || null,
    urgency: ['low', 'medium', 'high'].includes(String(c.urgency || '').toLowerCase()) ? String(c.urgency).toLowerCase() : 'medium',
    status: c.status || 'drafted',
    is_hazard: Boolean(c.is_hazard),
    is_simulated: Boolean(c.is_simulated),
    location: hasCoords ? `SRID=4326;POINT(${c.lng} ${c.lat})` : null,
    location_label: c.location_label || '',
    area_key: c.area_key || '',
    sla_hours: Number(c.sla_hours) || 72,
    due_at: c.due_at || null,
    auto_escalated_at: c.auto_escalated_at || null,
    escalation_target: c.escalation_target || null,
    english_letter: c.english_letter || null,
    regional_summary: c.regional_summary || null,
    created_at: c.created_at || new Date().toISOString(),
    updated_at: c.updated_at || new Date().toISOString()
  });
}

async function syncReportToSupabase(r) {
  if (!isSupabaseConfigured() || !r || !isUuid(r.id) || !isUuid(r.case_id) || !isUuid(r.user_id)) {
    return { skipped: true };
  }
  return restUpsert('reports', {
    id: r.id,
    case_id: r.case_id,
    user_id: r.user_id,
    description: r.description,
    language_code: r.language_code || 'en-IN',
    photo_path: r.photo_path || null,
    photo_hash: r.photo_hash || null,
    is_reused_photo: Boolean(r.is_reused_photo),
    created_at: r.created_at || new Date().toISOString()
  });
}

async function syncReplyToSupabase(reply) {
  if (!isSupabaseConfigured() || !reply || !isUuid(reply.id) || !isUuid(reply.case_id)) {
    return { skipped: true };
  }
  return restUpsert('department_replies', {
    id: reply.id,
    case_id: reply.case_id,
    actor_id: isUuid(reply.actor_id) ? reply.actor_id : null,
    reply_label: reply.reply_label,
    message: reply.message,
    is_simulated: Boolean(reply.is_simulated),
    approved_by: isUuid(reply.approved_by) ? reply.approved_by : null,
    created_at: reply.created_at || new Date().toISOString()
  });
}

async function syncCaseEventToSupabase(ev) {
  if (!isSupabaseConfigured() || !ev || !isUuid(ev.case_id)) return { skipped: true };
  return restUpsert('case_events', {
    case_id: ev.case_id,
    actor_id: isUuid(ev.actor_id) ? ev.actor_id : null,
    event_type: ev.event_type,
    from_status: ev.from_status || null,
    to_status: ev.to_status || null,
    details: ev.details || {},
    created_at: ev.created_at || new Date().toISOString()
  }, null);
}

async function uploadEvidenceToSupabase(photoRecord, buffer) {
  if (!isSupabaseConfigured() || !photoRecord || !buffer || !isUuid(photoRecord.uploaded_by)) {
    return { skipped: true };
  }
  const { url, serviceKey, bucket } = getConfig();
  const objectPath = `${photoRecord.case_id}/${photoRecord.id}`;
  try {
    const upResp = await fetch(`${url}/storage/v1/object/${encodeURIComponent(bucket)}/${objectPath}`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': photoRecord.mime_type || 'image/jpeg',
        'x-upsert': 'true'
      },
      body: buffer,
      signal: AbortSignal.timeout(10000)
    });
    if (!upResp.ok) {
      const detail = await upResp.text().catch(() => '');
      console.warn(`[Supabase Storage Upload] HTTP ${upResp.status}: ${detail.slice(0, 180)}`);
      return { ok: false, status: upResp.status };
    }
    await restUpsert('evidence_photos', {
      id: photoRecord.id,
      case_id: photoRecord.case_id,
      uploaded_by: photoRecord.uploaded_by,
      storage_path: objectPath,
      mime_type: photoRecord.mime_type || 'image/jpeg',
      size_bytes: photoRecord.size_bytes || buffer.length,
      sha256_hash: photoRecord.sha256_hash,
      kind: photoRecord.kind || 'follow_up',
      is_reused: Boolean(photoRecord.is_reused),
      metadata_stripped: Boolean(photoRecord.metadata_stripped),
      created_at: photoRecord.created_at || new Date().toISOString()
    });
    return { ok: true, storage_path: objectPath };
  } catch (err) {
    console.warn(`[Supabase Storage Upload] ${err.message}`);
    return { ok: false, error: err.message };
  }
}

async function restSelect(pathAndQuery) {
  const { url } = getConfig();
  const resp = await fetch(`${url}/rest/v1/${pathAndQuery}`, {
    headers: serviceHeaders(),
    signal: AbortSignal.timeout(7000)
  });
  if (!resp.ok) return null;
  const rows = await resp.json().catch(() => null);
  return Array.isArray(rows) ? rows : null;
}

function mapSupabaseCaseRow(row) {
  const coords = parsePostgisPoint(row.location);
  return {
    id: row.id,
    ticket_code: row.ticket_code,
    owner_id: row.owner_id,
    title: row.title,
    category: row.category,
    department: row.department,
    department_name: row.department_name,
    urgency: row.urgency || 'medium',
    status: row.status || 'drafted',
    is_hazard: Boolean(row.is_hazard),
    is_simulated: row.is_simulated !== false,
    lat: coords.lat,
    lng: coords.lng,
    location_label: row.location_label || '',
    area_key: row.area_key || '',
    sla_hours: Number(row.sla_hours) || 72,
    due_at: row.due_at || null,
    auto_escalated_at: row.auto_escalated_at || null,
    escalation_target: row.escalation_target || null,
    english_letter: row.english_letter || '',
    regional_summary: row.regional_summary || '',
    rule_version: row.rule_version || '2.0.0',
    rule_source: row.rule_source || 'routing_rules.json',
    ai_suggestion: row.ai_suggestion || null,
    code_decision: row.code_decision || null,
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at
  };
}

async function hydrateCaseChildren(caseIds) {
  const validIds = caseIds.filter(isUuid);
  if (!validIds.length) return { reports: [], replies: [], evidence: [], events: [] };
  const inList = `in.(${validIds.join(',')})`;
  const [reports, replies, evidence, events] = await Promise.all([
    restSelect(`reports?case_id=${inList}&select=*&order=created_at.asc`),
    restSelect(`department_replies?case_id=${inList}&select=*&order=created_at.asc`),
    restSelect(`evidence_photos?case_id=${inList}&select=*&order=created_at.asc`),
    restSelect(`case_events?case_id=${inList}&select=*&order=created_at.asc`)
  ]);
  return {
    reports: reports || [],
    replies: replies || [],
    evidence: evidence || [],
    events: events || []
  };
}

async function fetchCasesForUserFromSupabase(user, { limit = 200 } = {}) {
  if (!isSupabaseConfigured() || !user?.id) return null;
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 200));
  try {
    let caseRows = [];
    if (user.role === 'officer' || user.role === 'admin') {
      caseRows = (await restSelect(`cases?select=*&order=created_at.desc&limit=${safeLimit}`)) || [];
    } else if (isUuid(user.id)) {
      const [owned, userReports] = await Promise.all([
        restSelect(`cases?owner_id=eq.${encodeURIComponent(user.id)}&select=*&order=created_at.desc&limit=${safeLimit}`),
        restSelect(`reports?user_id=eq.${encodeURIComponent(user.id)}&select=case_id&limit=${safeLimit}`)
      ]);
      const byId = new Map((owned || []).map((c) => [c.id, c]));
      const extraIds = [...new Set((userReports || []).map((r) => r.case_id).filter((id) => isUuid(id) && !byId.has(id)))];
      if (extraIds.length) {
        const extra = await restSelect(`cases?id=in.(${extraIds.join(',')})&select=*`);
        for (const c of (extra || [])) byId.set(c.id, c);
      }
      caseRows = [...byId.values()];
    } else {
      return null;
    }

    if (!caseRows.length) {
      return { cases: [], reports: [], replies: [], evidence: [], events: [] };
    }
    const children = await hydrateCaseChildren(caseRows.map((c) => c.id));
    return {
      cases: caseRows.map(mapSupabaseCaseRow),
      ...children
    };
  } catch (err) {
    console.warn(`[Supabase Fetch Cases] ${err.message}`);
    return null;
  }
}

async function fetchCaseByIdFromSupabase(idOrTicketCode) {
  if (!isSupabaseConfigured() || !idOrTicketCode) return null;
  const raw = String(idOrTicketCode).trim();
  const filter = isUuid(raw)
    ? `id=eq.${encodeURIComponent(raw)}`
    : (/^[A-Za-z0-9_-]{3,40}$/.test(raw) ? `ticket_code=eq.${encodeURIComponent(raw)}` : null);
  if (!filter) return null;
  try {
    const rows = await restSelect(`cases?${filter}&select=*&limit=1`);
    if (!rows || !rows.length) return null;
    const caseRow = mapSupabaseCaseRow(rows[0]);
    const children = await hydrateCaseChildren([caseRow.id]);
    return { caseRow, ...children };
  } catch {
    return null;
  }
}

async function fetchEvidenceMetaFromSupabase(evidenceId) {
  if (!isSupabaseConfigured() || !isUuid(evidenceId)) return null;
  try {
    const rows = await restSelect(`evidence_photos?id=eq.${encodeURIComponent(evidenceId)}&select=*&limit=1`);
    return rows && rows.length ? rows[0] : null;
  } catch {
    return null;
  }
}

async function downloadEvidenceFromSupabase(storagePath) {
  if (!isSupabaseConfigured() || !storagePath || /\.\./.test(storagePath)) return null;
  const { url, serviceKey, bucket } = getConfig();
  try {
    const cleanPath = String(storagePath).replace(/^\/+/, '');
    const resp = await fetch(`${url}/storage/v1/object/${encodeURIComponent(bucket)}/${cleanPath}`, {
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`
      },
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) return null;
    return Buffer.from(await resp.arrayBuffer());
  } catch {
    return null;
  }
}

module.exports = {
  isUuid,
  getSupabaseHost,
  verifySupabaseConnection,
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
  uploadEvidenceToSupabase,
  fetchCasesForUserFromSupabase,
  fetchCaseByIdFromSupabase,
  fetchEvidenceMetaFromSupabase,
  downloadEvidenceFromSupabase
};
