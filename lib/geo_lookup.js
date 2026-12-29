'use strict';

const dns = require('dns').promises;
const net = require('net');
const { haversineMeters } = require('./db');

const UA = 'SankatSaathiCivicApp/1.0 (https://github.com/V07-cmd/sankatsaathi; civic-accountability-portal)';
const MAX_HTML_BYTES = 1024 * 1024; // 1 MB response cap

const NON_CIVIC_OFFICE_VALUES = new Set([
  'insurance', 'newspaper', 'moving_company', 'educational_institution',
  'company', 'it', 'telecommunication', 'travel_agent', 'lawyer', 'accountant',
  'estate_agent', 'advertising_agency', 'financial', 'employment_agency',
  'architect', 'consulting', 'courier', 'logistics', 'ngo', 'association'
]);

const NON_CIVIC_NAME_REGEX = /\b(marriage hall|banquet|coaching|institute|academy|classes|lic\b|life insurance|courier|dtdc|bhaskar|prabhat khabar|dainik|private limited|pvt\.?\s*ltd\b|atm\b|hotel|resort|mall|cinema|clinic|pharmacy|medical store)\b/i;

// Reject non-public IPs during redirect/SSRF checks
function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
  }
  return true;
}

function isAllowedGovHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h.length > 253) return false;
  // Require strict official Indian government district portal domains (single or multi-label under nic.in/gov.in)
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(nic|gov)\.in$/.test(h)) return false;
  // Block common non-directory internal subdomains
  const firstLabel = h.split('.')[0];
  if (/^(mail|webmail|vpn|internal|intranet|admin|sso|git|api|ftp|smtp|imap|portal-internal|localhost)$/.test(firstLabel)) {
    return false;
  }
  return true;
}

async function safeFetchGovHtml(startUrl, maxRedirects = 2) {
  let currentUrl = startUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const u = new URL(currentUrl);
    if (u.protocol !== 'https:' || !isAllowedGovHostname(u.hostname)) return null;
    try {
      const resolved = await dns.lookup(u.hostname, { all: true });
      if (!resolved.length || resolved.some((r) => isPrivateOrReservedIp(r.address))) return null;
    } catch {
      return null;
    }

    const res = await fetch(u.toString(), {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000)
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return null;
      currentUrl = new URL(loc, u).toString();
      continue;
    }
    if (!res.ok) return null;
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html')) return null;

    // Stream with strict byte cap to prevent OOM
    const reader = res.body?.getReader?.();
    if (!reader) return null;
    const chunks = [];
    let total = 0;
    while (total < MAX_HTML_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_HTML_BYTES) {
        chunks.push(value.subarray(0, MAX_HTML_BYTES - (total - value.byteLength)));
        try { await reader.cancel(); } catch {}
        break;
      }
      chunks.push(value);
    }
    return { html: Buffer.concat(chunks).toString('utf8'), finalUrl: u.toString() };
  }
  return null;
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/&ndash;/gi, '-')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function deobfuscateNicEmail(raw) {
  return decodeHtmlEntities(String(raw || '').replace(/<[^>]{0,200}>/g, ' '))
    .replace(/\s*\[at\]\s*/gi, '@')
    .replace(/\s*\(at\)\s*/gi, '@')
    .replace(/\s*\[dot\]\s*/gi, '.')
    .replace(/\s*\(dot\)\s*/gi, '.')
    .replace(/\s+/g, '')
    .replace(/[;,]+$/, '')
    .toLowerCase();
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<script\b[^>]*>[^<]*<\/script\s*>/gi, ' ')
      .replace(/<style\b[^>]*>[^<]*<\/style\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' | ')
      .replace(/<[^>]{0,300}>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

// Non-backtracking bounded table scanner (avoids quadratic ReDoS on malformed HTML)
function extractTableRows(html) {
  const rows = [];
  const lower = html.toLowerCase();
  let pos = 0;
  while (rows.length < 250) {
    const start = lower.indexOf('<tr', pos);
    if (start === -1) break;
    const tagEnd = lower.indexOf('>', start);
    if (tagEnd === -1) break;
    const end = lower.indexOf('</tr', tagEnd);
    if (end === -1) break;
    const rowSlice = html.slice(tagEnd + 1, end);
    const cells = [];
    const rLow = rowSlice.toLowerCase();
    let cp = 0;
    while (cells.length < 12) {
      const cStart = rLow.indexOf('<td', cp);
      if (cStart === -1) break;
      const cTagEnd = rLow.indexOf('>', cStart);
      if (cTagEnd === -1) break;
      const cEnd = rLow.indexOf('</td', cTagEnd);
      if (cEnd === -1) break;
      cells.push(rowSlice.slice(cTagEnd + 1, cEnd));
      cp = cEnd + 5;
    }
    if (cells.length >= 2) rows.push(cells);
    pos = end + 5;
  }
  return rows;
}

function extractAddressMeta(addr = {}, displayName = '') {
  const city = addr.city || addr.town || addr.municipality || addr.state_district || addr.county || '';
  const district = (addr.state_district || addr.county || city || '').replace(/\s*district$/i, '').trim();
  return {
    display_name: displayName || [addr.road, addr.suburb, city, addr.state, addr.postcode].filter(Boolean).join(', '),
    city,
    district,
    state: addr.state || '',
    postcode: addr.postcode || ''
  };
}

function isValidCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

async function geocodePlace(query) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return null;

  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&addressdetails=1&countrycodes=in&limit=3`;
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const list = await res.json();
      const hit = Array.isArray(list) ? list[0] : null;
      const lat = hit && hit.lat !== '' && hit.lat !== null ? Number(hit.lat) : NaN;
      const lng = hit && hit.lon !== '' && hit.lon !== null ? Number(hit.lon) : NaN;
      if (hit && isValidCoord(lat, lng)) {
        return { source: 'osm_nominatim', lat, lng, ...extractAddressMeta(hit.address || {}, hit.display_name) };
      }
    }
  } catch (err) {
    console.warn(`[geo_lookup] Nominatim error: ${err.message}`);
  }

  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5`;
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const json = await res.json();
      const hit = (json.features || []).find((f) => String(f?.properties?.countrycode || '').toUpperCase() === 'IN');
      if (hit?.geometry?.coordinates?.length === 2) {
        const lng = Number(hit.geometry.coordinates[0]);
        const lat = Number(hit.geometry.coordinates[1]);
        if (isValidCoord(lat, lng)) {
          const p = hit.properties || {};
          return {
            source: 'photon_osm',
            lat,
            lng,
            display_name: [p.name, p.street, p.locality, p.district, p.city, p.state, p.postcode].filter(Boolean).join(', '),
            city: p.city || p.county || '',
            district: p.county || p.city || '',
            state: p.state || '',
            postcode: p.postcode || ''
          };
        }
      }
    }
  } catch (err) {
    console.warn(`[geo_lookup] Photon error: ${err.message}`);
  }
  return null;
}

async function fetchNearbyAuthorityOffices(lat, lng, radiusMeters = 8000) {
  if (lat === '' || lat === null || lat === undefined || lng === '' || lng === null || lng === undefined) return [];
  const nLat = Number(lat);
  const nLng = Number(lng);
  const r = Math.max(1000, Math.min(15000, Number(radiusMeters) || 8000));
  if (!isValidCoord(nLat, nLng)) return [];

  const query = `[out:json][timeout:10];(
    node["office"~"^(government|administrative|energy_supplier|water_utility|municipality)$"](around:${r},${nLat},${nLng});
    way["office"~"^(government|administrative|energy_supplier|water_utility|municipality)$"](around:${r},${nLat},${nLng});
    node["amenity"~"^(townhall|police|courthouse|public_building)$"](around:${r},${nLat},${nLng});
    way["amenity"~"^(townhall|police|courthouse|public_building)$"](around:${r},${nLat},${nLng});
  );out center 60;`;

  try {
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return [];
    const json = await res.json();
    const candidates = [];
    for (const el of json.elements || []) {
      const tags = el.tags || {};
      const name = String(tags.name || tags['name:en'] || '').trim();
      const officeTag = String(tags.office || '').toLowerCase();
      if (!name || NON_CIVIC_OFFICE_VALUES.has(officeTag) || NON_CIVIC_NAME_REGEX.test(name)) continue;
      const eLat = Number(el.lat ?? el.center?.lat);
      const eLng = Number(el.lon ?? el.center?.lon);
      if (!isValidCoord(eLat, eLng)) continue;
      candidates.push({
        name,
        category: tags.amenity || officeTag || 'government',
        distance_km: Math.round((haversineMeters({ lat: nLat, lng: nLng }, { lat: eLat, lng: eLng }) / 1000) * 100) / 100,
        address: [tags['addr:street'], tags['addr:suburb'], tags['addr:city'], tags['addr:postcode']].filter(Boolean).join(', ') || tags['addr:full'] || '',
        phone: tags.phone || tags['contact:phone'] || '',
        lat: eLat,
        lng: eLng,
        url: `https://www.openstreetmap.org/?mlat=${encodeURIComponent(eLat)}&mlon=${encodeURIComponent(eLng)}#map=16/${encodeURIComponent(eLat)}/${encodeURIComponent(eLng)}`
      });
    }
    // Sort BEFORE deduplicating so the closest branch of duplicate names is kept!
    candidates.sort((a, b) => a.distance_km - b.distance_km);
    const seen = new Set();
    const offices = [];
    for (const o of candidates) {
      const key = `${o.name.toLowerCase()}|${o.lat.toFixed(3)}|${o.lng.toFixed(3)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      offices.push(o);
      if (offices.length >= 8) break;
    }
    return offices;
  } catch (err) {
    console.warn(`[geo_lookup] Overpass error: ${err.message}`);
    return [];
  }
}

async function fetchRealNicDirectory(districtOrCity) {
  const slug = String(districtOrCity || '')
    .toLowerCase()
    .replace(/\s*district$/i, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 40);
  if (!slug || slug.length < 3 || !isAllowedGovHostname(`${slug}.nic.in`)) {
    return { officers: [], portal_url: null };
  }

  const urls = [
    `https://${slug}.nic.in/whos-who/`,
    `https://${slug}.gov.in/whos-who/`,
    `https://${slug}.nic.in/directory/`,
    `https://${slug}.nic.in/contact-directory/`
  ];

  for (const url of urls) {
    try {
      const fetched = await safeFetchGovHtml(url);
      if (!fetched || fetched.html.length < 1000) continue;

      const officers = [];
      const seen = new Set();
      for (const cells of extractTableRows(fetched.html)) {
        // Handle optional S.No. leading column
        const startIdx = /^\d{1,3}\.?$/.test(stripTags(cells[0])) && cells.length >= 3 ? 1 : 0;
        const name = stripTags(cells[startIdx] || '');
        const role = stripTags(cells[startIdx + 1] || '');
        if (!name || !role || /^(name|officer name|sl\.?\s*no\.?)$/i.test(name) || name.length > 90 || role.length > 140) continue;

        let email = '';
        let phone = '';
        for (const rawCell of cells.slice(startIdx + 2)) {
          if (!email) {
            const mailto = rawCell.match(/mailto:([^"'\s>]+)/i);
            const candidate = mailto ? deobfuscateNicEmail(mailto[1]) : deobfuscateNicEmail(rawCell);
            const emailHit = candidate.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
            if (emailHit) email = emailHit[0].toLowerCase();
          }
          if (!phone) {
            const txt = stripTags(rawCell);
            const phoneHit = txt.match(/(?:\+91[\s-]?)?[0-9][0-9\s-]{6,14}[0-9]/);
            if (phoneHit && !/\b\d{4}-\d{2}-\d{2}\b/.test(phoneHit[0]) && !/\b\d{2}-\d{2}-\d{4}\b/.test(phoneHit[0])) {
              phone = phoneHit[0].trim().slice(0, 32);
            }
          }
        }
        const key = `${name.toLowerCase()}|${role.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        officers.push({ name, role, email, phone, source_url: fetched.finalUrl });
      }
      if (officers.length > 0) {
        officers.sort((a, b) => {
          const score = (o) => {
            const r = o.role.toLowerCase();
            if (/deputy commissioner|district magistrate|\bcollector\b/.test(r)) return 100;
            if (/municipal commissioner|deputy development/.test(r)) return 90;
            if (/superintendent of police|supply officer|executive engineer/.test(r)) return 80;
            if (o.email) return 60;
            return 20;
          };
          return score(b) - score(a);
        });
        return { officers: officers.slice(0, 6), portal_url: fetched.finalUrl };
      }
    } catch {}
  }
  return { officers: [], portal_url: null };
}

module.exports = { geocodePlace, fetchNearbyAuthorityOffices, fetchRealNicDirectory };
