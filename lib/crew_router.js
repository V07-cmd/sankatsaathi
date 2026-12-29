'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const { haversineMeters } = require('./db');

let cachedOrTools = null;
function hasOrTools() {
  if (cachedOrTools !== null) return cachedOrTools;
  try {
    execFileSync('python3', ['-c', 'import ortools'], { stdio: 'ignore', timeout: 3000 });
    cachedOrTools = true;
  } catch {
    cachedOrTools = false;
  }
  return cachedOrTools;
}

function priorityWeight(c) {
  let w = 1.0;
  if (c.is_hazard) w += 4.0;
  if (c.urgency === 'high') w += 2.0;
  else if (c.urgency === 'medium') w += 0.8;
  if (c.status === 'escalated' || c.status === 'reopened') w += 1.5;
  return w;
}

function computeRouteStats(depot, orderedStops) {
  let totalKm = 0;
  let prev = depot;
  for (const s of orderedStops) {
    totalKm += haversineMeters(prev, s) / 1000;
    prev = s;
  }
  const driveMinutes = Math.round((totalKm / 24) * 60);
  const workMinutes = orderedStops.length * 20;
  return {
    total_distance_km: Math.round(totalKm * 100) / 100,
    estimated_minutes: driveMinutes + workMinutes,
    drive_minutes: driveMinutes
  };
}

function preservesHazardPriority(arr) {
  let sawNonHazard = false;
  for (const s of arr) {
    if (!s.is_hazard) sawNonHazard = true;
    else if (sawNonHazard) return false;
  }
  return true;
}

function optimizeCrewRoute(openCases, depot = { lat: 22.5726, lng: 88.3639, label: 'City Depot' }) {
  const stops = openCases
    .filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng) && c.status !== 'verified_fixed')
    .map((c) => ({
      id: c.id,
      ticket_code: c.ticket_code,
      title: c.title,
      category: c.category,
      department: c.department,
      status: c.status,
      urgency: c.urgency,
      is_hazard: Boolean(c.is_hazard),
      lat: c.lat,
      lng: c.lng,
      priority_weight: priorityWeight(c)
    }));

  if (!stops.length) {
    return {
      ok: true,
      solver: hasOrTools() ? 'google_ortools_vrp' : 'weighted_2opt_fallback',
      depot,
      stops: [],
      total_distance_km: 0,
      estimated_minutes: 0
    };
  }

  if (hasOrTools()) {
    try {
      const input = JSON.stringify({ depot, stops });
      const out = execFileSync('python3', [path.join(__dirname, '..', 'scripts', 'ortools_route.py')], {
        input,
        encoding: 'utf8',
        timeout: 10000
      });
      const parsed = JSON.parse(out);
      // Verify solver actually returned ALL stops (never drop stops when unsolved!)
      if (parsed?.ok && Array.isArray(parsed.order) && parsed.order.length === stops.length) {
        const byId = new Map(stops.map((s) => [s.id, s]));
        const ordered = parsed.order.map((id) => byId.get(id)).filter(Boolean).map((s, idx) => ({ ...s, stop_number: idx + 1 }));
        if (ordered.length === stops.length) {
          return { ok: true, solver: 'google_ortools_vrp', depot, stops: ordered, ...computeRouteStats(depot, ordered) };
        }
      }
    } catch {}
  }

  // Deterministic danger-weighted nearest-neighbor + interior-hazard-safe 2-opt
  const remaining = [...stops];
  const ordered = [];
  let cur = depot;
  while (remaining.length) {
    let bestIdx = 0;
    let bestCost = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const s = remaining[i];
      const distKm = haversineMeters(cur, s) / 1000;
      const cost = distKm / Math.pow(s.priority_weight, 1.35);
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    const next = remaining.splice(bestIdx, 1)[0];
    ordered.push(next);
    cur = next;
  }

  const allHazardsFirst = preservesHazardPriority(ordered);
  for (let i = 0; i < ordered.length - 1; i += 1) {
    for (let k = i + 1; k < ordered.length; k += 1) {
      const candidate = [...ordered.slice(0, i), ...ordered.slice(i, k + 1).reverse(), ...ordered.slice(k + 1)];
      if (allHazardsFirst && !preservesHazardPriority(candidate)) continue;
      if (computeRouteStats(depot, candidate).total_distance_km + 0.05 < computeRouteStats(depot, ordered).total_distance_km) {
        ordered.splice(0, ordered.length, ...candidate);
      }
    }
  }

  return {
    ok: true,
    solver: 'weighted_2opt_fallback',
    note: 'Python ortools not installed on host — using pure-JS danger-weighted 2-opt optimizer.',
    depot,
    stops: ordered.map((s, idx) => ({ ...s, stop_number: idx + 1 })),
    ...computeRouteStats(depot, ordered)
  };
}

module.exports = { hasOrTools, optimizeCrewRoute, priorityWeight };
