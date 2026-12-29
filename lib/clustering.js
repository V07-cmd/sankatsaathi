'use strict';

const fs = require('fs');
const path = require('path');
const { geoDistanceKm } = require('./assets');

const COMPLAINTS_PATH = process.env.VERCEL
  ? path.join('/tmp', 'sankatsaathi', 'data', 'complaints.json')
  : path.join(__dirname, '..', 'data', 'complaints.json');

const EMERGENCY_PATTERNS = [
  { key: 'ambulance_blocked', regex: /\b(ambulance|emergency\s*vehicle|emergency\s*lane)\b/i },
  { key: 'live_wire_spark', regex: /\b(live\s*wire|hanging\s*wire|snapped\s*wire|spark|sparking|electrocution|electric\s*shock|short\s*circuit|bare\s*wire|nangi\s*taar)\b/i },
  { key: 'fire_explosion', regex: /\b(fire|smoke|blast|explode|burning|aag|chingari)\b/i },
  { key: 'road_cave_in', regex: /\b(cave[\s-]*in|sinkhole|collapsed|bridge\s*crack|flyover\s*crack)\b/i },
  { key: 'hospital_school_hazard', regex: /\b(hospital|school|clinic|ambulance\s*gate|children\s*crossing)\b/i },
  { key: 'gas_or_severe_flood', regex: /\b(gas\s*leak|severe\s*flood|pipe\s*burst|flooded\s*ward)\b/i }
];

function ensureStoreFile() {
  const dir = path.dirname(COMPLAINTS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(COMPLAINTS_PATH)) fs.writeFileSync(COMPLAINTS_PATH, '[]\n', 'utf8');
}

function readComplaints() {
  ensureStoreFile();
  try {
    const raw = fs.readFileSync(COMPLAINTS_PATH, 'utf8').trim();
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeComplaints(complaints) {
  ensureStoreFile();
  fs.writeFileSync(COMPLAINTS_PATH, JSON.stringify(complaints, null, 2) + '\n', 'utf8');
}

/**
 * Zero-token deterministic department classification across all departments in routing_rules.json.
 */
function classifyDepartment(text, routingRules) {
  const normalized = (text || '').toLowerCase();
  const departments = routingRules.departments || [];
  const defaultDept =
    departments.find((d) => d.id === routingRules.default_department_id) || departments[0];

  let bestDept = defaultDept;
  let bestScore = -1;
  let bestMatched = [];
  let bestHighUrgency = false;

  for (const dept of departments) {
    let score = 0;
    const matched = [];
    for (const kw of dept.keywords || []) {
      const k = kw.toLowerCase();
      if (k && normalized.includes(k)) {
        score += k.includes(' ') ? 3 : 2;
        matched.push(kw);
      }
    }
    const highUrgencyHits = (dept.high_urgency_keywords || []).filter((kw) =>
      normalized.includes(kw.toLowerCase())
    );
    if (highUrgencyHits.length > 0) {
      score += highUrgencyHits.length * 2;
    }

    if (score > bestScore) {
      bestScore = score;
      bestDept = dept;
      bestMatched = matched.slice(0, 6);
      bestHighUrgency = highUrgencyHits.length > 0;
    }
  }

  return {
    department: bestDept,
    confidence: bestScore > 0 ? Number(Math.min(0.98, 0.55 + bestScore * 0.06).toFixed(2)) : 0.4,
    matched_keywords: bestMatched,
    high_urgency_match: bestHighUrgency
  };
}

function detectEmergencyOverride(text) {
  const source = text || '';
  const reasons = [];
  for (const pattern of EMERGENCY_PATTERNS) {
    if (pattern.regex.test(source)) {
      reasons.push(pattern.key);
    }
  }
  return {
    is_emergency: reasons.length > 0,
    reasons
  };
}

function parseGeoInput(input) {
  if (!input) return null;
  if (typeof input === 'object' && input.lat !== undefined && input.lng !== undefined) {
    const lat = Number(input.lat);
    const lng = Number(input.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  }
  if (typeof input === 'string') {
    const m = input.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
    if (m) {
      const lat = Number(m[1]);
      const lng = Number(m[2]);
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
    }
  }
  return null;
}

/**
 * Matches incoming complaint against existing open complaints by:
 *   department_id + (same asset_id OR geo-radius <= 0.5km OR same locality)
 */
function findMatchingCluster(complaints, { departmentId, assetId, locality, ward, geo }) {
  const open = complaints.filter((c) => {
    const s = String(c.status || '').toLowerCase();
    return s !== 'resolved' && s !== 'closed';
  });

  const normLocality = (locality || '').trim().toLowerCase();
  const normWard = (ward || '').trim().toLowerCase();

  for (const existing of open) {
    if (existing.department_id !== departmentId) continue;

    if (assetId && existing.asset_id && existing.asset_id.toLowerCase() === assetId.toLowerCase()) {
      return { cluster_root: existing, match_reason: 'department_and_asset_id' };
    }

    if (geo && existing.geo) {
      const dist = geoDistanceKm(geo, existing.geo);
      if (dist <= 0.5) {
        return { cluster_root: existing, match_reason: 'department_and_geo_radius', distance_km: Number(dist.toFixed(3)) };
      }
    }

    if (normLocality && existing.locality && existing.locality.toLowerCase() === normLocality) {
      return { cluster_root: existing, match_reason: 'department_and_locality' };
    }

    if (normWard && existing.ward && existing.ward.toLowerCase() === normWard && !normLocality) {
      return { cluster_root: existing, match_reason: 'department_and_ward' };
    }
  }

  return { cluster_root: null, match_reason: 'new_cluster' };
}

/**
 * Zero-token deterministic priority scoring engine.
 * Levels: CRITICAL | HIGH | MEDIUM | LOW
 */
function computePriority({ trafficCount = 1, repeatFailureCount = 0, emergencyOverride = false, highUrgencyMatch = false }) {
  let score = 0;

  // Traffic contribution (max 40)
  score += Math.min(40, Math.max(0, trafficCount) * 8);
  // Repeat asset failure history (max 25)
  score += Math.min(25, Math.max(0, repeatFailureCount) * 7);
  // Department high urgency keyword hit
  if (highUrgencyMatch) score += 15;
  // Emergency override pushes straight into CRITICAL
  if (emergencyOverride) score = Math.max(score + 35, 92);

  score = Math.min(100, Math.round(score));

  let level = 'LOW';
  if (emergencyOverride || score >= 75) {
    level = 'CRITICAL';
  } else if (score >= 50) {
    level = 'HIGH';
  } else if (score >= 25) {
    level = 'MEDIUM';
  }

  return {
    priority_score: score,
    priority_level: level
  };
}

function saveComplaint(record) {
  const complaints = readComplaints();
  complaints.push(record);
  writeComplaints(complaints);
  return record;
}

function updateComplaint(ticketId, updater) {
  const complaints = readComplaints();
  const idx = complaints.findIndex((c) => c.ticket_id === ticketId);
  if (idx === -1) return null;
  const updated = typeof updater === 'function' ? updater({ ...complaints[idx] }) : { ...complaints[idx], ...updater };
  complaints[idx] = updated;
  writeComplaints(complaints);
  return updated;
}

function syncClusterCounts(clusterId, newTrafficCount, newAffectedCitizens, priorityObj) {
  const complaints = readComplaints();
  let changed = false;
  for (const c of complaints) {
    if (c.cluster_id === clusterId) {
      c.traffic_count = newTrafficCount;
      c.affected_citizens = newAffectedCitizens;
      c.priority_score = Math.max(Number(c.priority_score) || 0, priorityObj.priority_score);
      if (priorityObj.priority_level === 'CRITICAL') c.priority_level = 'CRITICAL';
      else if (priorityObj.priority_level === 'HIGH' && c.priority_level !== 'CRITICAL') c.priority_level = 'HIGH';
      changed = true;
    }
  }
  if (changed) writeComplaints(complaints);
}

/**
 * Boost matching open cluster with a verified external civic signal (idempotent per signal_id).
 */
function boostClusterWithSignal(clusterId, signalId) {
  const complaints = readComplaints();
  const siblings = complaints.filter((c) => c.cluster_id === clusterId);
  if (siblings.length === 0) return null;

  const root = siblings[0];
  const existingIds = Array.isArray(root.external_signal_ids) ? root.external_signal_ids : [];
  if (existingIds.includes(signalId)) {
    return null;
  }

  const nextSignalIds = [...existingIds, signalId];
  const nextExternalCount = nextSignalIds.length;
  const nextTrafficCount = (Number(root.traffic_count) || 1) + 1;
  const nextAffected = Math.max(Number(root.affected_citizens) || 18, nextTrafficCount * 18);

  const priorityObj = computePriority({
    trafficCount: nextTrafficCount,
    repeatFailureCount: Number(root.repeat_failure_count) || 0,
    emergencyOverride: Boolean(root.emergency_override),
    highUrgencyMatch: false
  });

  for (const c of siblings) {
    c.external_signal_ids = nextSignalIds;
    c.external_signal_count = nextExternalCount;
    c.traffic_count = nextTrafficCount;
    c.affected_citizens = nextAffected;
    c.priority_score = Math.max(Number(c.priority_score) || 0, priorityObj.priority_score);
    if (priorityObj.priority_level === 'CRITICAL') c.priority_level = 'CRITICAL';
    else if (priorityObj.priority_level === 'HIGH' && c.priority_level !== 'CRITICAL') c.priority_level = 'HIGH';
    else if (priorityObj.priority_level === 'MEDIUM' && c.priority_level === 'LOW') c.priority_level = 'MEDIUM';
  }

  writeComplaints(complaints);
  return {
    cluster_id: clusterId,
    traffic_count: nextTrafficCount,
    external_signal_count: nextExternalCount,
    affected_citizens: nextAffected,
    priority_score: siblings[0].priority_score,
    priority_level: siblings[0].priority_level
  };
}

function getComplaintById(ticketId) {
  const complaints = readComplaints();
  return complaints.find((c) => c.ticket_id === ticketId) || null;
}

function listComplaints(filters = {}) {
  let list = readComplaints();

  if (filters.status) {
    const status = String(filters.status).trim().toLowerCase();
    list = list.filter((c) => String(c.status || '').toLowerCase() === status);
  }
  if (filters.priority) {
    const priority = String(filters.priority).trim().toLowerCase();
    list = list.filter((c) => String(c.priority_level || '').toLowerCase() === priority);
  }
  if (filters.department) {
    const dept = String(filters.department).trim().toLowerCase();
    list = list.filter((c) => String(c.department_id || '').toLowerCase() === dept);
  }
  if (filters.ward) {
    const ward = String(filters.ward).trim().toLowerCase();
    list = list.filter((c) => String(c.ward || '').toLowerCase().includes(ward));
  }

  return list.sort((a, b) => {
    const scoreDiff = (Number(b.priority_score) || 0) - (Number(a.priority_score) || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
}

module.exports = {
  COMPLAINTS_PATH,
  readComplaints,
  writeComplaints,
  classifyDepartment,
  detectEmergencyOverride,
  parseGeoInput,
  findMatchingCluster,
  computePriority,
  saveComplaint,
  updateComplaint,
  syncClusterCounts,
  boostClusterWithSignal,
  getComplaintById,
  listComplaints
};
