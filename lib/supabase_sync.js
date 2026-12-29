'use strict';

// Zero-dependency Supabase REST & Private Storage integration (Node 18+ fetch).
// Active ONLY when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set in .env.
// NEVER expose SUPABASE_SERVICE_ROLE_KEY to the browser or public endpoints.

const { isSupabaseConfigured } = require('./db');

function getConfig() {
  return {
    url: (process.env.SUPABASE_URL || '').trim().replace(/\/$/, ''),
    serviceKey: (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
    anonKey: (process.env.SUPABASE_ANON_KEY || '').trim(),
    bucket: (process.env.SUPABASE_EVIDENCE_BUCKET || 'case-evidence').trim()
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

async function verifySupabaseConnection() {
  if (!isSupabaseConfigured()) {
    return { configured: false, connected: false, mode: 'local_json_store' };
  }
  const { url, bucket } = getConfig();
  try {
    const [dbResp, bucketResp] = await Promise.all([
      fetch(`${url}/rest/v1/cases?select=id&limit=1`, {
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
      connected: dbResp.ok,
      schema_ready: dbResp.ok,
      db_status: dbResp.status,
      evidence_bucket: bucket,
      bucket_exists: bucketResp.ok,
      bucket_is_private: bucketPrivate,
      mode: dbResp.ok ? 'supabase' : 'supabase_error_fallback_local'
    };
  } catch (err) {
    return {
      configured: true,
      connected: false,
      schema_ready: false,
      error: err.message,
      mode: 'supabase_error_fallback_local'
    };
  }
}

async function restUpsert(table, row, onConflict = 'id') {
  if (!isSupabaseConfigured() || !row) return { skipped: true };
  const { url } = getConfig();
  try {
    const resp = await fetch(`${url}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
      method: 'POST',
      headers: serviceHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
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

async function syncCaseToSupabase(c) {
  if (!isSupabaseConfigured() || !c) return { skipped: true };
  const hasCoords = Number.isFinite(c.lat) && Number.isFinite(c.lng);
  return restUpsert('cases', {
    id: c.id,
    ticket_code: c.ticket_code || null,
    owner_id: c.owner_id || null,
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
  if (!isSupabaseConfigured() || !r) return { skipped: true };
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
  if (!isSupabaseConfigured() || !reply) return { skipped: true };
  return restUpsert('department_replies', {
    id: reply.id,
    case_id: reply.case_id,
    actor_id: reply.actor_id || null,
    reply_label: reply.reply_label,
    message: reply.message,
    is_simulated: Boolean(reply.is_simulated),
    approved_by: reply.approved_by || null,
    created_at: reply.created_at || new Date().toISOString()
  });
}

async function uploadEvidenceToSupabase(photoRecord, buffer) {
  if (!isSupabaseConfigured() || !photoRecord || !buffer) return { skipped: true };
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
      uploaded_by: photoRecord.uploaded_by || null,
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

module.exports = {
  verifySupabaseConnection,
  syncCaseToSupabase,
  syncReportToSupabase,
  syncReplyToSupabase,
  uploadEvidenceToSupabase
};
