'use strict';

const fs = require('fs');
const path = require('path');

const ASSETS_PATH = path.join(__dirname, '..', 'data', 'assets.json');
const ASSETS_CATALOG_PATH = path.join(__dirname, '..', 'assets_catalog.json');

let cachedAssets = null;

function loadAssets() {
  if (!cachedAssets) {
    const srcPath = fs.existsSync(ASSETS_PATH)
      ? ASSETS_PATH
      : (fs.existsSync(ASSETS_CATALOG_PATH) ? ASSETS_CATALOG_PATH : null);
    if (!srcPath) {
      cachedAssets = [];
      return cachedAssets;
    }
    const raw = fs.readFileSync(srcPath, 'utf8');
    const parsed = JSON.parse(raw);
    cachedAssets = Array.isArray(parsed) ? parsed : [];
  }
  return cachedAssets;
}

function reloadAssets() {
  cachedAssets = null;
  return loadAssets();
}

function geoDistanceKm(a, b) {
  if (!a || !b) return Infinity;
  const lat1 = Number(a.lat);
  const lng1 = Number(a.lng);
  const lat2 = Number(b.lat);
  const lng2 = Number(b.lng);
  if ([lat1, lng1, lat2, lng2].some((v) => !Number.isFinite(v))) return Infinity;

  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h = s1 * s1 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * s2 * s2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function getRepeatFailureCount(asset) {
  if (!asset || !Array.isArray(asset.maintenance_history)) return 0;
  return asset.maintenance_history.length;
}

function getTotalRepairCostInr(asset) {
  if (!asset || !Array.isArray(asset.maintenance_history)) return 0;
  return asset.maintenance_history.reduce((sum, item) => sum + (Number(item.cost_inr) || 0), 0);
}

function enrichAsset(asset) {
  if (!asset) return null;
  const repeatFailureCount = getRepeatFailureCount(asset);
  const totalRepairCost = getTotalRepairCostInr(asset);
  return {
    ...asset,
    repeat_failure_count: repeatFailureCount,
    total_repair_cost_inr: totalRepairCost,
    is_hotspot: repeatFailureCount >= 2
  };
}

function getAssetById(assetId) {
  if (!assetId) return null;
  const target = String(assetId).trim().toLowerCase();
  const found = loadAssets().find((a) => a.asset_id.toLowerCase() === target);
  return enrichAsset(found || null);
}

/**
 * Deterministic civic asset lookup.
 * Priority: exact asset_id -> alias/locality/ward match -> geo-radius (<= 1.2 km) -> department fallback.
 */
function lookupAsset({ departmentId, text = '', location = '', geo = null, assetId = null, visionHint = '' } = {}) {
  const assets = loadAssets();
  const combined = `${assetId || ''} ${text} ${location} ${visionHint}`.toLowerCase();

  // 1. Exact asset_id match (explicit param or embedded in text / vision output)
  if (assetId) {
    const exact = assets.find((a) => a.asset_id.toLowerCase() === String(assetId).trim().toLowerCase());
    if (exact) return { asset: enrichAsset(exact), match_method: 'exact_asset_id' };
  }
  const embedded = assets.find((a) => combined.includes(a.asset_id.toLowerCase()));
  if (embedded) return { asset: enrichAsset(embedded), match_method: 'embedded_asset_id' };

  // Prefer candidates in the resolved department, but allow cross-dept if strong alias matches
  const deptCandidates = departmentId
    ? assets.filter((a) => a.department_id === departmentId)
    : assets;
  const pool = deptCandidates.length ? deptCandidates : assets;

  // 2. Alias / locality / ward / name scoring
  let bestAsset = null;
  let bestScore = 0;

  for (const asset of pool) {
    let score = 0;
    for (const alias of asset.aliases || []) {
      const a = alias.toLowerCase();
      if (a && combined.includes(a)) {
        score += a.includes(' ') ? 5 : 3;
      }
    }
    if (asset.locality && combined.includes(asset.locality.toLowerCase())) score += 4;
    if (asset.ward && combined.includes(asset.ward.toLowerCase())) score += 2;
    if (asset.asset_type && combined.includes(asset.asset_type.replace(/_/g, ' '))) score += 2;

    if (score > bestScore) {
      bestScore = score;
      bestAsset = asset;
    }
  }

  if (bestAsset && bestScore >= 3) {
    return { asset: enrichAsset(bestAsset), match_method: 'alias_locality' };
  }

  // 3. Geo-radius match (<= 1.2 km)
  if (geo && Number.isFinite(Number(geo.lat)) && Number.isFinite(Number(geo.lng))) {
    let nearest = null;
    let minDist = Infinity;
    for (const asset of pool) {
      const dist = geoDistanceKm(geo, asset.geo);
      if (dist < minDist) {
        minDist = dist;
        nearest = asset;
      }
    }
    if (nearest && minDist <= 1.2) {
      return {
        asset: enrichAsset(nearest),
        match_method: 'geo_radius',
        distance_km: Number(minDist.toFixed(3))
      };
    }
  }

  // 4. Department fallback (most relevant asset in that department if any)
  if (deptCandidates.length > 0) {
    return { asset: enrichAsset(deptCandidates[0]), match_method: 'department_default' };
  }

  return { asset: null, match_method: 'unmatched' };
}

function getAssetHotspots(filters = {}) {
  let list = loadAssets().map(enrichAsset);

  if (filters.department) {
    const dept = String(filters.department).trim().toLowerCase();
    list = list.filter((a) => a.department_id.toLowerCase() === dept);
  }
  if (filters.ward) {
    const ward = String(filters.ward).trim().toLowerCase();
    list = list.filter((a) => (a.ward || '').toLowerCase().includes(ward));
  }
  if (filters.asset_id) {
    const id = String(filters.asset_id).trim().toLowerCase();
    list = list.filter((a) => a.asset_id.toLowerCase() === id);
  }
  if (filters.hotspot === true || filters.hotspot === 'true') {
    list = list.filter((a) => a.is_hotspot);
  }

  return list.sort((a, b) => b.repeat_failure_count - a.repeat_failure_count || b.total_repair_cost_inr - a.total_repair_cost_inr);
}

module.exports = {
  loadAssets,
  reloadAssets,
  geoDistanceKm,
  getRepeatFailureCount,
  getTotalRepairCostInr,
  getAssetById,
  lookupAsset,
  getAssetHotspots
};
