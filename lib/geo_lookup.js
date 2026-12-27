'use strict';

// Extracted & streamlined from Drive sankatsaathi/lib/geo_authorities.js (zero external deps)
const UA = 'SankatSaathiCivicApp/1.0 (https://github.com/V07-cmd/sankatsaathi; civic-accountability-portal)';

const NON_CIVIC_OFFICE_VALUES = new Set([
  'insurance', 'newspaper', 'moving_company', 'educational_institution',
  'company', 'it', 'telecommunication', 'travel_agent', 'lawyer', 'accountant',
  'estate_agent', 'advertising_agency', 'financial', 'employment_agency',
  'architect', 'consulting', 'courier', 'logistics', 'ngo', 'association'
]);

const NON_CIVIC_NAME_REGEX = /\b(marriage hall|banquet|coaching|institute|academy|classes|lic\b|life insurance|courier|dtdc|bhaskar|prabhat khabar|dainik|private limited|pvt\.?\s*ltd|bank\b|atm\b|hotel|resort|mall|cinema|clinic|pharmacy|medical store)\b/i;

function geoDistanceKm(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

function deobfuscateNicEmail(raw) {
  return String(raw || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s*\[at\]\s*/gi, '@')
    .replace(/\s*\(at\)\s*/gi, '@')
    .replace(/\s*\[dot\]\s*/gi, '.')
    .replace(/\s*\(dot\)\s*/gi, '.')
    .replace(/\s+/g, '')
    .replace(/[;,]+$/, '')
    .toLowerCase();
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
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

async function geocodePlace(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  const candidates = [q];
  const parts = q.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) candidates.push(parts[parts.length - 1]);

  for (const term of candidates) {
    try {
      const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(term)}&format=json&addressdetails=1&countrycodes=in&limit=3`;
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
      if (res.ok) {
        const list = await res.json();
        const hit = Array.isArray(list) ? list[0] : null;
        if (hit && Number.isFinite(Number(hit.lat)) && Number.isFinite(Number(hit.lon))) {
          return { source: 'osm_nominatim', lat: Number(hit.lat), lng: Number(hit.lon), ...extractAddressMeta(hit.address || {}, hit.display_name) };
        }
      }
    } catch {}
  }

  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5`;
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const json = await res.json();
      const hit = (json.features || []).find((f) => {
        const cc = String(f?.properties?.countrycode || '').toUpperCase();
        return !cc || cc === 'IN';
      });
      if (hit?.geometry?.coordinates?.length === 2) {
        const [lng, lat] = hit.geometry.coordinates;
        const p = hit.properties || {};
        return {
          source: 'photon_osm',
          lat: Number(lat),
          lng: Number(lng),
          display_name: [p.name, p.street, p.locality, p.district, p.city, p.state, p.postcode].filter(Boolean).join(', '),
          city: p.city || p.county || '',
          district: p.county || p.city || '',
          state: p.state || '',
          postcode: p.postcode || ''
        };
      }
    }
  } catch {}
  return null;
}

async function fetchNearbyAuthorityOffices(lat, lng, radiusMeters = 8000) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  const r = Math.max(1000, Math.min(15000, Number(radiusMeters) || 8000));
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return [];

  const query = `[out:json][timeout:10];(
    node["office"~"government|administrative|energy_supplier|water_utility|municipality"](around:${r},${nLat},${nLng});
    way["office"~"government|administrative|energy_supplier|water_utility|municipality"](around:${r},${nLat},${nLng});
    node["amenity"~"townhall|police|courthouse|public_building"](around:${r},${nLat},${nLng});
    way["amenity"~"townhall|police|courthouse|public_building"](around:${r},${nLat},${nLng});
  );out center 25;`;

  try {
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return [];
    const json = await res.json();
    const seen = new Set();
    const offices = [];
    for (const el of json.elements || []) {
      const tags = el.tags || {};
      const name = String(tags.name || tags['name:en'] || '').trim();
      const officeTag = String(tags.office || '').toLowerCase();
      if (!name || NON_CIVIC_OFFICE_VALUES.has(officeTag) || NON_CIVIC_NAME_REGEX.test(name)) continue;
      const eLat = Number(el.lat ?? el.center?.lat);
      const eLng = Number(el.lon ?? el.center?.lon);
      if (!Number.isFinite(eLat) || !Number.isFinite(eLng)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      offices.push({
        name,
        category: tags.amenity || officeTag || 'government',
        distance_km: Math.round(geoDistanceKm({ lat: nLat, lng: nLng }, { lat: eLat, lng: eLng }) * 100) / 100,
        address: [tags['addr:street'], tags['addr:suburb'], tags['addr:city'], tags['addr:postcode']].filter(Boolean).join(', ') || tags['addr:full'] || '',
        phone: tags.phone || tags['contact:phone'] || '',
        lat: eLat,
        lng: eLng,
        url: `https://www.openstreetmap.org/?mlat=${encodeURIComponent(eLat)}&mlon=${encodeURIComponent(eLng)}#map=16/${encodeURIComponent(eLat)}/${encodeURIComponent(eLng)}`
      });
    }
    offices.sort((a, b) => a.distance_km - b.distance_km);
    return offices.slice(0, 8);
  } catch {
    return [];
  }
}

async function fetchRealNicDirectory(districtOrCity) {
  const slug = String(districtOrCity || '').toLowerCase().replace(/\s*district$/i, '').replace(/[^a-z0-9]/g, '');
  if (!slug || slug.length < 3) return { officers: [], portal_url: null };

  const urls = [
    `https://${slug}.nic.in/whos-who/`,
    `https://${slug}.gov.in/whos-who/`,
    `https://${slug}.nic.in/directory/`,
    `https://${slug}.nic.in/contact-directory/`
  ];

  for (const url of urls) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(7000) });
      if (!res.ok) continue;
      const html = await res.text();
      if (!html || html.length < 1000) continue;

      const officers = [];
      const seen = new Set();
      const rows = html.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) || [];
      for (const rowHtml of rows) {
        const cells = [...rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
        if (cells.length < 2) continue;
        const name = stripTags(cells[0]);
        const role = stripTags(cells[1]);
        if (!name || !role || /^name$/i.test(name) || name.length > 90 || role.length > 140) continue;
        let email = '';
        let phone = '';
        for (const rawCell of cells.slice(2)) {
          const txt = stripTags(rawCell);
          if (!email && /(@|\[at\]|\(at\))/i.test(txt)) {
            const c = deobfuscateNicEmail(txt);
            if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(c)) email = c;
          }
          if (!phone) {
            const ph = txt.replace(/[^0-9+,\-\s]/g, '').trim();
            if (/\d{7,}/.test(ph.replace(/\D/g, ''))) phone = ph.slice(0, 40);
          }
        }
        const key = `${name.toLowerCase()}|${role.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        officers.push({ name, role, email, phone, source_url: url });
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
        return { officers: officers.slice(0, 6), portal_url: url };
      }
    } catch {}
  }
  return { officers: [], portal_url: null };
}

module.exports = { geocodePlace, fetchNearbyAuthorityOffices, fetchRealNicDirectory };
